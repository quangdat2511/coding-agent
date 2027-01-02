# RPC mode and the shared Session composition

Status: accepted

Date: 2026-12-30

## Context

Only a person at the Full-screen TUI can drive a Session today. `coding-agent run` takes one Coding
Task, saves no Session and exists for the TerminalBench Evaluation
([ADR 0005](./0005-terminalbench-evaluation-protocol.md)). Item 19 of the Pi feature gap asks for an
RPC mode and an SDK. This stage also adds an agent for editors, over the Agent Client Protocol
(ACP), and a one-shot mode for the shell.

[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §7.1 kept the Session Controller
neutral to any interface so that another Client could attach later. This record says how one does.
It settles what every new Client shares, and the RPC protocol. The others build on it:

- [ADR 0026](./0026-one-shot-mode.md): one-shot mode, `coding-agent -p`.
- [ADR 0027](./0027-sdk.md): the SDK.
- [ADR 0028](./0028-acp-agent.md): the ACP agent.
- [ADR 0029](./0029-live-reasoning.md): reasoning, live in every Client.

This records decisions of the map [Wayfinder: Stage 6 Group 1, RPC mode, SDK and
ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543):

- [Research Pi's RPC mode, SDK and print mode](https://datn-fit-hcmus.atlassian.net/browse/CDA-544)
  read Pi at `earendil-works/pi` `295ba95` and wrote
  [`docs/research/pi-rpc-and-sdk.md`](../research/pi-rpc-and-sdk.md).
- [Research how Codex, Claude Code and OpenCode let programs drive
  them](https://datn-fit-hcmus.atlassian.net/browse/CDA-546) wrote
  [`docs/research/agents-driven-by-programs.md`](../research/agents-driven-by-programs.md).
- [Decide the shared Session composition and how many Sessions one process
  holds](https://datn-fit-hcmus.atlassian.net/browse/CDA-547) settled §§1 to 3.
- [Decide how a program answers Approvals, Extension Dialogs and Project
  Trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-548) settled §4.
- [Decide the RPC protocol](https://datn-fit-hcmus.atlassian.net/browse/CDA-549) settled §5.
- [Decide the command line, process lifecycle and one-shot
  mode](https://datn-fit-hcmus.atlassian.net/browse/CDA-550) settled §7.
- [Decide MCP Servers sent by an editor and sign-in outside the
  TUI](https://datn-fit-hcmus.atlassian.net/browse/CDA-554) settled §§8 and 9.
- [Decide how the build is verified across processes and
  platforms](https://datn-fit-hcmus.atlassian.net/browse/CDA-564) settled §10 and corrected §§1 and
  7.

The later tickets of the map changed some of the earlier ones. This record gives the final state.

## Decision

### 1. One Session for each process

- One Coding Agent process holds one Session. A program that wants several starts one child process
  for each and speaks RPC to it. So one lock for each process (ADR 0009 §5.1), no background
  Sessions (ADR 0009 §11) and one Project Trust for each process
  ([ADR 0020](./0020-project-trust.md) §5) stay true.
- There is no limit on how many children one parent starts.
- **Ending one Session.** The parent closes the child's standard input, and the child closes its
  Session (§7.2). After 10 s the parent kills it.
- **Children start detached on every platform.** On macOS and Linux that gives each child its own
  process group, because an editor such as Zed kills the whole group of its agent. On Windows a
  child that is not detached ends with its parent and saves nothing, even when the parent exits
  normally.
- What is left when something ends:

  | What happens | The Session | Commands and MCP Servers |
  | --- | --- | --- |
  | A normal end, or the parent dies | the run settles, the file is complete, the lock is released | stopped |
  | An editor ends the whole process tree on Windows | the last lines may be missing; the next open takes over the stale lock and marks the run interrupted | stopped |
  | A stuck child is killed after 10 s | as in the row above | on macOS and Linux they may keep running, which the docs say |

- **A child that crashes** fails only its own Session. Nothing restarts by itself. Reopening the
  Session starts a new child. ADR 0028 §7 lets the next message of a thread do that.
- **Two Sessions of one parent on the same Repository Root.** Children of the same parent do not
  show each other the notice of ADR 0009 §5.8. Every other Coding Agent still causes it. The parent
  gives its children a shared id in `initialize` (§5.4), and each saves it as an optional field of
  its lock record. The lock's `schemaVersion` stays 1, because older builds ignore unknown fields.
- **Provider keys.** A child of the ACP agent or of the SDK gets the original environment, provider
  keys included, through a launch path that is used only to start Coding Agent itself. The child
  removes the keys and protects itself as at any start
  ([ADR 0001](./0001-tool-contracts-and-safety-policy.md) §8).

### 2. `openSession`

An internal function, `openSession`, builds the Session for every Client.

- It does everything from the credentials to the Session Controller: Worktree, Session lock, Project
  Trust, settings, Extensions, MCP, Skills, Prompt Templates and the model.
- It returns a refusal `{ code, message }`, or the controller with one `close()`. `close()` settles
  the run, stops Extensions and MCP Servers, flushes settings, cleans up the Worktree, releases the
  lock and reports what happened.
- It never prints, reads the terminal or picks an exit code. The Client keeps the terminal check,
  the Keybindings File, the TUI, the printed text and the exit codes.
- The TUI, RPC mode and one-shot mode use it. `coding-agent run` keeps its own composition, so this
  stage cannot change a benchmark result. The SDK and the ACP agent reach it through RPC mode, and
  no package exports it.
- Where an earlier ADR says that a feature works in an interactive Session, that now means every
  Session that `openSession` builds. "Headless" keeps meaning `coding-agent run`.
- Moving this code out of `interactive.ts`, with no change in behavior, is the first build ticket.

### 3. Clients

- A Client is what drives one Session Controller, for a person or for a program: the Full-screen
  TUI, one-shot mode, or a program that speaks RPC. The SDK and the ACP agent are such programs.
  Each Session Controller has exactly one Client.
- ACP calls the editor a client. In this repository it is always "the editor".

### 4. Who answers

The Client answers every open question, by asking a person or by a rule of its own. When nobody can
answer, the answer is no, the model is told why, and the run goes on.

#### 4.1 Approvals

- RPC mode, the SDK, the ACP agent and one-shot mode use the `ask` Approval Policy only.
  `auto-approve` stays with `coding-agent run`. A program that wants everything allowed answers
  `allow` to each Approval, so each one is on record. It then carries the risk that ADR 0001 §8
  accepts because a person reads each `bash` command, and the docs say so.
- The answers are allow and deny. There is no "always allow" or "always reject". "Deny and stop" is
  a deny followed by `run.cancel`.
- An answer, a cancel, or the end of input closes an open Approval. The last two close it as
  `cancelled`. There is no time limit.
- The answer says whether a person or a rule decided: `run.resolveApproval` gains an optional
  `decidedBy`, `user` (the default) or `policy`. The record and the text for the model follow it.
- **A denial is not a failure.** Whoever denies, in the TUI too, the counter of consecutive
  recoverable failures stays as it is. `maxModelTurns` and `maxToolCalls` still bound a model that
  keeps asking.

#### 4.2 Extension Dialogs

- `ctx.hasUI` is true when the Client can answer dialogs. It is always true in the TUI and under the
  ACP agent, and false in one-shot mode. In RPC mode the program says so in `initialize`. When it
  cannot, each dialog gets its no-answer value at once.
- `hasUI` no longer switches off anything else. Extension Commands and `input` hooks work in every
  mode except `coding-agent run`.
- An open dialog still counts towards the active duration of the run. Only an Approval pauses that
  clock.

#### 4.3 Project Trust

- The flags, the saved decision and `defaultProjectTrust` apply to every Client in the order of
  ADR 0020 §2. When none of them decides, the repository stays untrusted until someone answers.
- In RPC mode the question is in the state (§5.8). The program may answer with `trust.decide`, and
  prompts do not wait for it.

#### 4.4 Client Actions and Extension output

RPC mode passes on every Client Action, notice, status and widget as it is. The program decides what
to do with each.

### 5. The protocol

A program speaks JSON-RPC 2.0 over standard input and output. It sends our Actions as requests. The
agent answers them and passes on what the Session Controller publishes. "The agent" in this section
is the `coding-agent rpc` process.

```text
program  {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"client":{"name":"my-tool","version":"1.0.0"},"dialogs":false}}
agent    {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agent":{"version":"0.0.1"},"state":{...},"commands":[...]}}
program  {"jsonrpc":"2.0","id":2,"method":"session.submit","params":{"text":"fix the failing test","kind":"followUp"}}
agent    {"jsonrpc":"2.0","id":2,"result":{"runId":"run-1"}}
agent    {"jsonrpc":"2.0","method":"session.update","params":{"type":"appended","entry":{"type":"run_started",...}}}
program  {"jsonrpc":"2.0","id":3,"method":"run.cancel","params":{"runId":"run-9"}}
agent    {"jsonrpc":"2.0","id":3,"error":{"code":1,"message":"...","data":{"code":"settled"}}}
```

Names in this example that the text below does not fix are a sketch.

#### 5.1 Messages and lines

- Only the program sends requests. The agent sends replies and one notification, `session.update`.
  Every method has a reply, so a message without an `id` is refused, and so is a batch. That is
  stricter than the standard.
- One message is one line of UTF-8 that ends at LF. An input line over 10 MiB, our limit for MCP, is
  refused and skipped. Output has no limit.
- The agent escapes U+2028, U+2029 and U+0085, which some line readers take for line ends.

#### 5.2 Errors

- A refusal is an error, so a program that forgets to check cannot take it for success. Every
  refusal has the code `1`, the controller's typed reason in `data`, and a sentence for a person in
  `message` (§6).
- `-32700` is a line that cannot be read, and `-32600` a missing `id` or a batch. Both have
  `id: null`. `-32601` is an unknown method. `-32602` is a wrong or unknown field: it names the
  field and never its value.
- After a malformed answer to an Approval, the Approval stays open.

#### 5.3 Order

- Each `session.submit` starts after the reply to the one before it. No other request waits, so
  `run.cancel` always gets through.
- The reply that names a run is sent before the updates of that run. Replies have no time limit.

#### 5.4 Opening

- The program speaks first with `initialize`, before the Session opens. It gives:
  - the protocol version, and the program's name and version, which are for diagnostics only;
  - `dialogs`: whether it can answer Extension Dialogs;
  - `history`: whether it wants the saved entries of a resumed Session, off by default;
  - `mcpServers`, optional (§8);
  - the id of its parent, optional (§1).
- What to open stays on the command line: the Session, the Worktree, the model and trust.
- The reply comes once the Session is open. It has the agent's version, the state and the Slash
  Commands. When the Session cannot open, the reply is the refusal of `openSession`.
- A second `initialize` is refused, and so is a request before the first one is answered.
- With `history: true` each saved entry arrives as a normal update, and the reply to `initialize`
  marks the end. History goes out at the reader's pace and does not count towards the limit of §5.9.
  Notices of this opening always arrive.

#### 5.5 Version

- The version is one integer. The agent refuses one it does not speak and names the ones it does.
- Within a version we only add. The program must ignore what it does not know. The agent refuses
  unknown methods and fields, so a safety setting is never dropped without a word.
- Version 1 freezes once the SDK and the ACP agent both run on it, and after the page `rpc.md` is
  written.

#### 5.6 Actions

The method is the id of our Action (ADR 0009 §7.3).

| | Actions |
| --- | --- |
| Exposed | `session.submit`, `session.compact`, `session.export`, `compaction.cancel`, `run.cancel`, `run.resolveApproval`, `dialog.resolve`, `trust.decide`, `model.list`, `model.select`, `thinking.set`, `queue.sendNow`, `queue.delete`, `queue.dequeue`, `extensions.reload` |
| Not exposed: they serve a screen, the person's settings or the process | `model.cycle`, `queue.edit`, `queue.editEnd`, `settings.get`, `settings.update`, `session.list`, `app.quit`, `login.resolve` |
| Not exposed: one process keeps one Session | `session.new`, `session.resume` |

- `coding-agent sessions --json` lists Sessions. Closing standard input quits. §9 covers sign-in.
- An Action that this table does not name is not exposed until a later record adds it. That includes
  `debug.write` and `bugReport.write` ([ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md)
  §8.2).
- Slash Commands in a prompt run as in the TUI. The docs warn programs that pass on other people's
  text.
- A typed `/new` reaches the program as the Client Action `new_session`, and `/resume` as
  `open_picker`, so that it can start another process. Both are refused when the TUI refuses them,
  such as during an Agent Run. An Extension's `newSession` is refused with a typed code.

#### 5.7 Updates

- `session.update` has three kinds: `appended` (one Session log entry) and `state`, as in the
  controller, and `commands` (the Slash Commands, when they change).
- Updates have no numbers, because a pipe loses nothing and there is no reconnect.
- Session log entries go out as they are, Run Events included, live and in the history. Only
  provider data stays out: `signature` and raw usage. The protocol version is the schema version
  that [ADR 0002](./0002-agent-session-state-machine-and-event-protocol.md) §7 asks for.
- Streamed text arrives in pieces, then whole when the message ends. Where it is cut is not
  promised.

#### 5.8 State

The state is sent whole at each change, without the Slash Commands and the TUI's key fields. New in
it, for every Client:

- `idle`: true only when nothing runs or is about to start.
- `run.itemIds`: the Follow-ups that the run took. A prompt is done when `run_settled` arrives for
  its run.
- The open Approval, with its ids, summary, tool name and arguments, so that a rule can decide from
  the state alone.
- The Project Trust question, with the resources it is about.

#### 5.9 A program that stops reading

- The run goes on and nothing is dropped. Above 64 MiB unsent, the agent ends as if standard input
  had closed, with a message on standard error.
- Redaction stays in the controller, which already redacts what it publishes.

#### 5.10 Types and schema

- The TypeScript types and the agent's side live in `packages/coding-agent/src/rpc/`. The client
  lives in `packages/coding-agent/src/sdk/`. Programs get the types and the client from the SDK, and
  there is no `./rpc` export (ADR 0027 §1).
- At run time the client imports neither the TUI nor the Session Controller, only their types.
  `check:runtime-imports` enforces this.
- A JSON Schema is generated from the types and committed. CI fails when it is out of date, so every
  change of the protocol shows in review. The agent checks requests with the same schema. What the
  agent sends is described by a schema that allows added fields (§5.5). The generator is
  `ts-json-schema-generator` (MIT), a new dev dependency.

### 6. What the Session Controller gains

Besides the state of §5.8, these are for every Client, the TUI included:

- The text before and after an `edit` or `write`, in the open Approval. It is never saved.
- A sentence for every refusal, without TUI keys or commands. The typed reason stays.
- An Extension Command counts as running until it ends, and its failure is reported. A cancel aborts
  its signal.
- The exit code of a command as a field of its Tool Result, and in its progress how much output it
  has written so far. The exit code goes into `metadata`, because `details` exists only on a
  successful result (ADR 0001 §6).
- A code on each notice that names a TUI command or flag, so that a Client can drop or reword it.

A retried model request sends no update. No Client shows retries today, and they happen inside the
model adapters.

The first, and both parts of the fourth, need a change in `packages/tools`, which Group 1 does not
own. ADR 0028 §9 says what the ACP agent does until they are in.

`coding-agent run` stays the same: `events.jsonl` leaves these new fields out (ADR 0005 §4).

### 7. The process

#### 7.1 Command and flags

- `coding-agent rpc` takes every flag of the TUI except `--resume`, which opens the Session picker.
- It has `--help`. Typed in a terminal, it says on standard error that it expects a program, and
  goes on.
- A program runs `coding-agent`. On Windows it runs the compiled `coding-agent.exe` by its full
  path, because the bin entry does not start there.

#### 7.2 Endings

The set of exit codes stays closed (ADR 0022 §1.1).

| What ends it | What happens first | Exit code |
| --- | --- | --- |
| Standard input ends, the parent dies, or `/quit` | the run is cancelled, its last updates and the final state are sent | 0 |
| The reader closes standard output | the run is cancelled | 0 |
| `initialize` is refused | the refusal is sent | 2 |
| `SIGINT`, `SIGTERM`, `SIGHUP` | the run is cancelled, the last output is sent | 130 |
| A second signal, or 8 s after a signal or the end of input | nothing more | 130 |
| A crash | a Crash Log and two lines on standard error | 70 |

- Except in the last two rows, an open Session is saved and its lock released before the process
  ends.
- A reader that closed shows as `EPIPE`, and on Linux also as `ESPIPE` (from source) or `ECONNRESET`
  (compiled) on the private descriptor of §7.3. All three exit 0. Any other write error, such as a
  full disk, exits 2.
- On Windows no signal handler runs: `SIGTERM` ends the process at once. `SIGHUP` is not handled
  there, as today.
- The docs tell programs to keep standard input open until the run is done, because closing it
  cancels the run, and to always read standard error, because a full pipe can block the agent.
- With `--worktree`, a normal end cleans up as after a Quit and says so on standard error. A signal
  keeps the Worktree.

#### 7.3 Standard output carries only the protocol

- Everything that is not a protocol line goes to standard error.
- On macOS and Linux the process moves the real standard output to a private descriptor at start and
  points descriptor 1 at standard error, through `bun:ffi`. What an Extension prints, or a child
  with inherited output, then lands on standard error.
- On Windows that is impossible: `SetStdHandle` changes nothing and `_dup2` breaks all output. There
  a guard in JavaScript catches `console.log`, `console.info` and `process.stdout.write`. It misses
  `Bun.write(Bun.stdout)`, `Bun.stdout.writer()`, `fs.writeSync(1)` and children with inherited
  output.
- On Windows each protocol line therefore also starts with a line end. Stray text without a line end
  then becomes a line of its own, and cannot swallow the message after it. Our client skips empty
  lines and lines that are not JSON.
- `coding-agent acp` and one-shot mode do the same.

#### 7.4 Crash

- The program sees exit code 70 and the two lines on standard error, and no protocol message.
- `entryMode` in the Crash Log (ADR 0022 §4.2) gains `rpc`, `acp` and `one-shot`. `headless` keeps
  meaning `coding-agent run`.

#### 7.5 Telemetry

Telemetry works as in the TUI ([ADR 0023](./0023-telemetry.md)). "Interactive only" there was
written when `coding-agent run` was the only other mode.

### 8. MCP Servers

- **Who loads MCP.** Every Session that `openSession` builds reads the MCP Configuration Files, as
  the TUI does ([ADR 0021](./0021-mcp.md)). Only `coding-agent run` stays without MCP.
- **Servers from the Client.** `initialize` has an optional `mcpServers`, in the shape of our file.
  - On an equal name the Client's server replaces the whole entry from our files, because a program
    that passes a server means that one.
  - Values are literal, without `${VAR}`. Names follow the rule of our file.
  - `initialize` refuses an invalid entry and names the field, never its value.
- **Project Trust.** The Client's servers start without it, like those of the global file, because
  they come from whoever started us. Every MCP tool call still needs an Approval, and the
  repository's own file stays behind Project Trust.
- **How long they live.** As long as the process. `/reload` keeps them. They are never saved, so a
  resumed Session has only the servers it is given that time. `/mcp enable` and `/mcp disable`
  refuse on them and say that the server came from the editor or program, because there is no file
  to change.
- **MCP turned off.** With `--no-mcp`, or when an Extension has replaced `builtin:mcp`, the Client's
  servers are ignored with one notice. It is not a refusal, because editors send their servers every
  time.
- **Waiting.** In every Client except the TUI, a run starts only when each server has connected or
  failed, also after `/reload`. The limit is the server's own `connectTimeout`. After 3 s a notice
  names the servers it waits for, and a stop works meanwhile. A failed server gives a notice and
  never blocks the Session.
- **HTTP servers** follow the rule of our file: `https`, or `http` on this machine only. SSE is not
  supported. The person signs in with `/mcp login <server>`, and the tokens go to the MCP Auth
  Store. Where the Client cannot show a text field, that command waits for the browser instead of
  cancelling itself.
- **Secrets.** Values of `env` and `headers` are never saved, logged or put on a command line.
  Because a server can print its own token, the redactor learns two kinds of value of 8 characters
  or more:
  - every header value, except harmless ones such as `Content-Type`;
  - `env` values whose name looks secret (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `AUTH`).

  Redacting every `env` value would also remove words like `production` and folder paths from the
  whole Session.

### 9. Sign-in outside the TUI

- `coding-agent auth login [provider]` and `coding-agent auth logout [provider]` have the steps and
  the Model Providers of `/login` and `/logout`, as plain terminal prompts. They need a terminal,
  and there is no flag for a key. Like `/login`, signing in selects no model.
- Keys never cross the protocol. A program passes a key through the environment of the child.
  `/login` and `/logout` outside the TUI are refused with a sentence that names the command.
- With no credentials, RPC mode opens the Session, and a prompt is refused with `no_model`. The
  sentence names `coding-agent auth login` and the environment variables.
- Every Session, the TUI included, checks whether the Credentials File changed before each run and
  before it lists models. Without this, signing in from one Session leaves the others on the old
  credentials. The check is the one of [ADR 0024](./0024-login-storage.md) §2.

### 10. Verification

- **From source**, in the three test jobs of today (`ubuntu-24.04`, `macos-26`, `windows-2025`),
  real processes run on every pull request.
- **Compiled**, one short pass on each platform for each of `rpc`, `-p`, the SDK and `acp`: open,
  one prompt with an Approval, close.
- **Endings.** After every ending, one shared helper checks the exit code, that standard output held
  only the protocol or the answer, that the Session opens again with its run settled or marked
  interrupted, that the lock is free, and that no process is left. `rpc` covers every ending. `-p`,
  `acp` and the SDK cover only their own. Signal checks are skipped on Windows.
- **Time limits.** Tests use short limits through a test-only entry point, never through a flag of
  the product. One test on each platform waits for the real 8 s and 10 s.
- **One scripted model**, `packages/coding-agent/tests/support/loopback-model.ts`, serves our tests,
  the ACP kit and the checks by hand.
- **`coding-agent run` stays the same.** Before the first build ticket, the request bodies and
  `events.jsonl` of one run with Tool Calls are recorded for each of the Anthropic, Google and Chat
  Completions adapters. A test compares them.

### 11. Amendments to earlier ADRs

- **ADR 0001 §4, §6, §8**: the Client answers under `ask`, the exit code field, the launch path that
  passes the environment on, and more redacted values.
- **ADR 0002 §3, §4, §6, §7**: a denial leaves the failure counter alone, the size of the output in
  progress, the protocol version as schema version.
- **[ADR 0003](./0003-mvp-context-planning-verification-and-session-memory.md) §4**: a denial leaves
  the failure counter alone.
- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §2, §6, §9**: the new commands,
  `auth login`, and the import check of the client.
- **ADR 0005 §3, §4, §5**: `coding-agent run` does not change, and `events.jsonl` leaves the new
  fields out.
- **ADR 0009 §5.2, §5.5, §5.8, §6.8, §7.1, §7.2, §7.3, §8.1, §9.1, §9.5, §11**: the parent id in the
  lock, endings, one Client for each controller, the state, the Actions and the refusals.
- **[ADR 0011](./0011-extensions-api.md) §4.1, §4.4, §5.5**: what `ctx.hasUI` means.
- **[ADR 0014](./0014-slash-commands.md) §1.2, §2.1, §2.3, §3.4, §3.6**: Slash Commands outside the
  TUI, `/new`, an Extension's `newSession`, and Extension Commands that count as running.
- **[ADR 0018](./0018-powershell-tool-and-tool-selection.md) §6**: `--tools` in the new modes.
- **ADR 0020 §4, §7**: who answers the question outside the TUI.
- **ADR 0021 §1.3, §2.2, §2.3, §2.4, §3.3, §5.1, §7.1, §7.2, §7.4**: §8 of this record.
- **ADR 0022 §1.1, §1.2, §1.3, §4.2**: the exit codes, closed readers, the 8 s limit, `entryMode`.
- **ADR 0023 §5.2, §6**: telemetry in the new modes.
- **ADR 0024 §2, §5, §6**: when a Session reads the Credentials File again, `auth login` and
  `auth logout`.

### 12. Amendments

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **Exposed Actions** (§5.6): adds `packages.list` and `extensions.cancelReload` to the `Exposed`
  Actions table. See ADR 0030 §§5.1, 5.2.

On 2027-01-02, [CDA-590](https://datn-fit-hcmus.atlassian.net/browse/CDA-590) amended this record:

- **Extension Commands** (§6): a program can follow a command that it sent to its end.
  - In `extensionCommands`, `startedIds` has the ids of the runs, Manual Compactions, Steers and
    Follow-ups that the command started, and `cancelled` says that its signal was aborted. A command
    counts as running until all that it sent has started, also when its handler did not wait.
  - The Session notice of a command that failed has its `commandId`.
  - `run.cancel` takes a `commandId` instead of a `runId`, and aborts that command alone.
- **Prompts behind a run** (§6): `session.submit` takes an `afterRunId`. Once that run, or one after
  it, has ended without success, a prompt that would start a run or wait in the Prompt Queue is
  refused with `run_before_unsuccessful`. A program cannot know of such an end in time, for example
  while an `input` hook still runs. The agent knows the last 100 runs of its process, and an
  `afterRunId` that it does not know refuses nothing.
- **Virtual Models** (§6): `routing` in the state has the `commandId` of the Extension Command or the
  `itemIds` of the Follow-ups that the model is picked for, and neither for a `session.submit`.
- **Follow-ups that cannot start** (§6): their Session notice has `refusedStart`, with the `itemIds` of
  the Follow-ups and the `message` of the refusal, so that a program can tell whose start it was.

## Considered options

- **Several Sessions in one process**, as the servers of Codex and OpenCode do. Two loads of one
  Extension file share its top-level variables, and one unhandled rejection ends the process for
  every Session in it (ADR 0022 §1.1). Rejected.
- **Pi's RPC protocol as it is.** It has no version, no check of arguments, no error codes and no
  Approval. Rejected.
- **A reply with `ok: false` for a refusal.** A program that forgets to check takes it for success.
  Rejected.
- **Switching Session inside one process**, as the TUI does. The program can start another process,
  and a process then means the same Session from start to end. Rejected.
- **A time limit for an open question.** We found none in Codex, Claude Code or OpenCode. Rejected.
- **`auto-approve` for programs.** ADR 0001 reserves it for isolated harnesses, and it refuses to
  start with a Credentials File. Rejected.
- **A new package for the protocol types.** The client imports only types from the rest of the
  package, so it can be split out later. Rejected for now.
- **Numbered updates and a snapshot for reconnecting** (ADR 0009 §11). They serve a network client,
  which this stage leaves out. Rejected.
- **Exit codes 129 and 143 for signals**, as in Pi. The closed set already has 130. Rejected.
- **Replacing `process.stdout.write` everywhere** to keep standard output clean. `console.log` in
  Bun goes around it. Kept only where nothing better works, on Windows.
- **Sending keys or the sign-in dialog over the protocol.** The controller does not redact that
  dialog, on purpose. Rejected.

## Consequences

- A program in any language can drive a Session, and what it sees is what the TUI sees.
- Several Sessions cost several processes. In the prototype each child used 86 to 170 MB, and each
  starts its own copy of the MCP Servers.
- `interactive.ts` shrinks to what belongs to the terminal.
- The Session log entries become a public contract. A change to one that is not an addition needs a
  new protocol version.
- `packages/coding-agent/CONTEXT.md` changes **Client** and gains **RPC mode**.
  `packages/agent-core/CONTEXT.md` changes **Approval** and **Approval Policy**.
- Group 2 (MCP) is told about the third source of MCP Servers, the wait before a run, and what
  `/mcp` refuses. Group 3 is told about `auth login`, `auth logout` and the check of the Credentials
  File. Group 1 builds all of it and asks both groups to review.
- Build tickets are in the epic "Build Stage 6: RPC mode, SDK and ACP".
