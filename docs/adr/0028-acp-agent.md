# The ACP agent

Status: accepted

Date: 2026-12-30

## Context

People who work in an editor want Coding Agent there, with diffs and Approvals in the editor's own
panels. The [Agent Client Protocol](https://agentclientprotocol.com) (ACP) lets one agent work in
Zed, in JetBrains IDEs, and in VS Code through an extension.

This records decisions of the map [Wayfinder: Stage 6 Group 1, RPC mode, SDK and
ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543):

- [Research ACP and what editors expect from an
  agent](https://datn-fit-hcmus.atlassian.net/browse/CDA-545) read ACP at `507bb6e5` and Zed at
  `653d9b9f`, and wrote [`docs/research/acp-agent.md`](../research/acp-agent.md).
- [Prototype an ACP agent running in Zed](https://datn-fit-hcmus.atlassian.net/browse/CDA-552) tried
  it by hand in Zed and VS Code, and settled §3 and the restart in §7.
- [Decide how ACP maps onto a Session](https://datn-fit-hcmus.atlassian.net/browse/CDA-553) settled
  most of the rest.
- [Decide how a program answers Approvals, Extension Dialogs and Project
  Trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-548) settled §6.
- [Decide MCP Servers sent by an editor and sign-in outside the
  TUI](https://datn-fit-hcmus.atlassian.net/browse/CDA-554) settled §10.
- [Decide how the build is verified across processes and
  platforms](https://datn-fit-hcmus.atlassian.net/browse/CDA-564) settled §11 and a part of §7.

The ACP agent is a Client that drives each Session through the SDK ([ADR 0027](./0027-sdk.md)), and
so over RPC ([ADR 0025](./0025-rpc-mode.md)). ACP calls the editor a client. Here it is always "the
editor".

## Decision

### 1. The process

- `coding-agent acp` speaks ACP to one editor over standard input and output. It is a thin process:
  it starts one child, `coding-agent rpc`, for each thread, and one thread is one Session. It runs
  no Extensions and no tools. It protects its own memory like any other start
  ([ADR 0001](./0001-tool-contracts-and-safety-policy.md) §8), because it holds the provider keys
  for its children.
- It starts its children with its own executable, detached (ADR 0025 §1).
- **Flags.** It takes `--provider`, `--model`, `--thinking`, `--tools`, `--no-trust-project`, the
  flags for Extensions, Skills, Prompt Templates and MCP, and `--login` (§10). They count for every
  thread.
- It refuses `--repo-root`, `--worktree`, `--continue`, `--session` and `--resume`, because the
  editor picks the folder and the Session. It refuses `--trust-project`, `--trust-repo-extensions`
  and `--trust-repo-settings`, because one process opens many repositories.
- It ends like RPC mode (ADR 0025 §7.2), with 10 s instead of 8 for its children to close.
- The standard error of each child goes to the standard error of `acp`, each line with the short
  Session id in front, so that it lands in the editor's log.
- **Library.** `@agentclientprotocol/sdk` (Apache-2.0), pinned to an exact version. The agent
  catches every error itself first, because the library passes the text of an unknown error on to
  the editor.

### 2. Methods and folders

- Offered: `session/new`, `session/load`, `session/resume`, `session/list`, `session/close`,
  `session/prompt`, `session/cancel` and `session/set_config_option`, and the text of files
  mentioned in a prompt (`embeddedContext`). The ACP session id is our Session id.
- Not offered: delete, because Coding Agent never deletes a Session file; rename and images; and
  extra folders, because a Session has one Repository Root.
- `cwd` becomes the Repository Root exactly as sent. A Worktree is a folder like any other.
- Loading a Session from another folder is refused. The log names the right folder, and the error
  does not (§5.4).
- `session/list` without a folder covers every Repository Root: newest first, in pages, without
  Sessions that cannot be opened.

### 3. What it uses of the editor

- It uses everything the editor offers: the whole file in a diff, live command output, forms,
  notices and error replies. Where an editor lacks one of them, it falls back to text or a
  permission card.
- **Files and commands.** Our tools keep working on disk. The agent does not use the editor's file
  and terminal methods, because the Path Jail and the key-free environment of commands (ADR 0001)
  hold only when we do the work ourselves. ACP v2 drops these methods too. The cost: the agent sees
  unsaved text only in mentioned files, and Zed's bar to keep or reject edits stays empty.

### 4. Menus and Slash Commands

- Two menus, as config options: Model, with only Available Models, grouped by Model Provider, and
  Thinking Level. There are no modes, because `ask` is the only Approval Policy here. A change
  during a run counts from the next Agent Run.
- Zed remembers a picked model for new threads, so there it wins over `defaultModel`.
- The editor lists `/compact`, `/export`, `/reload` and `/trust`, and every Extension Command, Skill
  and Prompt Template. `/trust` shows the trust card again, because otherwise only the TUI could
  undo a wrong "Do not trust".
- A built-in command that is not listed but still arrives gets one line that says where to do it.

### 5. Turns

#### 5.1 A second prompt

A prompt during a run is queued as a Follow-up and gets its own reply. A stop ends the run and every
waiting prompt as `cancelled`. If the run fails, the waiting prompts get an error that says they did
not start. There is no steering, because ACP has no method for it.

#### 5.2 How a turn ends

| What happened | Reply |
| --- | --- |
| The run succeeded, or a Slash Command handled the text | `end_turn` |
| A stop, even if the cancel itself timed out | `cancelled` |
| `maxModelTurns` was reached | `max_turn_requests` |
| The model hit its output limit | `max_tokens` |
| Any other failure, a refused prompt or a crash | an error (§5.4) |

We never send `refusal`, because Zed then removes the prompt from view while our Session keeps it.
Without a model, the error points to the model menu.

#### 5.3 Extension Commands

The turn stays open until the command and the run it started have both ended, and the reply is the
result of that run. A stop ends the turn at once, closes the command's open questions and cancels
its run.

#### 5.4 Errors

An error reply is one fixed sentence of ours, without paths, Session names or text from a provider
or a command. Zed sends the text of every error it shows with its telemetry, which is on by default.
The details go into the thread's own line (§8) and the log. If a thread cannot open, only the log
has them.

### 6. Questions

- **Approvals** are permission requests with two choices, allow and deny. There is no "always". An
  unknown outcome counts as deny.
- **Extension Dialogs** use forms where the editor has them. Elsewhere `select` and `confirm` become
  permission requests, and `input` and `editor` get their no-answer value. `ctx.hasUI` is always
  true.
- **Project Trust** is a card in the thread, before the first prompt runs. An editor such as Zed
  does not tell the agent whether it trusts the folder. A stop at the card cancels the prompt, and
  the card returns with the next one. "Ask later" runs the prompt untrusted.

### 7. Opening again, and a child that ends

- **In use.** A Session held by another process is refused, as in the TUI. One that is already open
  in this `acp` process is closed and opened again, or refused while a run is active.
- **A thread without a prompt yet** has no Session file. If it is open in this process,
  `session/resume` and `session/load` succeed and keep its child. Otherwise it is unknown
  (`-32002`).
- **After a crash** (exit code 70 or a signal) the thread says that Coding Agent stopped
  unexpectedly, that what it saved is kept, and that the next message starts it again. That message
  starts the Session in a new child. Nothing starts again without a new message, and other threads
  go on.
- If that start fails (exit code 2), the reason is a line in the thread.

### 8. What the thread shows

- **A stop or a failure leaves a line**, such as "Stopped." or "Failed: the model request failed:
  500". Without it a stopped answer ends in the middle of a sentence, and once the editor's error
  bar is closed, nothing says what went wrong.
- **Reasoning** arrives live as `agent_thought_chunk` ([ADR 0029](./0029-live-reasoning.md)).
- **Notices** are text in the thread during a turn. Outside a turn they use the `notice` update, or
  text where the editor has none. Trust notices are dropped, because the trust card already asks.
  Statuses and widgets of Extensions are dropped, and commands that need our screen are not listed.
- **Mentioned files.** The path stays in the sentence, and the text of the file follows after the
  message, up to 40 KiB for each file, the output limit of our tools. Above that, and always in a
  Slash Command, only the path is sent. A mentioned file outside the Repository Root is included
  too: the person chose it, and the Path Jail limits only the agent's tools.
- **Reopened threads** show everything that is saved, with the "Stopped." and "Failed: ..." lines.
  - A Skill comes back as `/skill:<name>` with its arguments. A Prompt Template comes back as its
    full text, because only that is saved ([ADR 0014](./0014-slash-commands.md) §4.8).
  - An `edit` shows only the changed lines and a `write` only its new text, because the old file is
    not saved.
  - Notices do not come back.
- **Small defaults.**
  - A Tool Call that did not run says "Denied", "Stopped before it started" or "Skipped", with the
    reason.
  - ACP v1 has no live output for a command that the agent runs itself. The agent supports the
    `_meta` names of Zed (`terminal_output`) and of ACP Patchbay for VS Code
    (`terminal_output_delta`). The final output replaces it at the end.
  - Verification shows as a card. Compaction uses the editor's own display, or text where there is
    none.
  - An Extension Message appears only with `display: true`, with the id of its Extension in front.
  - The title of the thread is the Session name. The cost is left out when it is unknown.

### 9. Until `packages/tools` has the new fields

Three parts of ADR 0025 §6 need a change in `packages/tools`: the text before and after an `edit` or
`write`, the exit code, and the size of the output. Until they are in, the ACP agent does what the
prototype did. It applies the edit itself to show the diff, reads the exit code from the text for
the model, and compares each progress update with the one before.

### 10. MCP Servers and sign-in

- **MCP Servers of the editor** are passed on to the child (ADR 0025 §8).
  - The agent converts the editor's free-form names to our rule, so `My Server` becomes `My_Server`.
    What happens when two names become the same is not decided here.
  - It skips a server that we cannot use, opens the thread and shows a notice.
  - After a crash it sends them again from memory.
  - ACP makes the editor responsible for asking about servers from the files of a workspace.
- **Signing in.** The agent offers one method, the terminal sign-in, and only when the editor says
  it can run one. The editor can only add arguments to the command it already runs, so
  `coding-agent acp --login` runs the same steps as `coding-agent auth login` (ADR 0025 §9). After a
  first sign-in the thread points to the model menu.
- **No credentials.** With no Available Model at all, opening the thread fails with `-32000`. When
  the sign-in expired or the provider rejects the key, the prompt fails with `-32000`.
- `auth/status` and the ACP `logout` are not offered. Every Session and the TUI share the
  Credentials File, so signing out stays with `coding-agent auth logout`. The editor does not list
  `/login` and `/logout`.

### 11. Verification

- **The ACP Test Compatibility Kit** runs in its own CI job on Ubuntu, pinned to commit `9ac481c8`
  (v0.6.0). A newer version comes in its own pull request.
  - It blocks a pull request once the ACP agent passes.
  - No failure is accepted, advisory ones included. The exit code of the kit ignores those, so the
    job reads its JSON report.
  - `ACP-PERM-001`, `ACP-PERM-002`, `ACP-CANCEL-001` and `ACP-CANCEL-002` have to pass and not be
    skipped. The kit skips them when the model does not play along, and a skip looks like success.
- **By hand**, once, when the agent is complete: Zed and VS Code, on macOS and on Windows. Linux is
  left to CI.
- The other checks are those of ADR 0025 §10.

### 12. Amendments to earlier ADRs

The changes that this agent needs in the Session Controller serve every Client, so ADR 0025 §6
records them. These are its own:

- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §9.1**: the flags of
  `coding-agent acp`.
- **ADR 0014 §1.2, §2.1**: which commands an editor lists.
- **[ADR 0018](./0018-powershell-tool-and-tool-selection.md) §6**: `--tools` counts for every
  thread.
- **[ADR 0020](./0020-project-trust.md) §2, §4, §7.2**: `--trust-project` is refused, and the
  question is a card in the thread.
- **[ADR 0021](./0021-mcp.md) §2.2**: an MCP Server of the editor that we cannot use is skipped with
  a notice.
- **[ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md) §1.3**: 10 s instead of 8.
- **[ADR 0024](./0024-login-storage.md) §5**: `coding-agent acp --login`.

### 13. Amendments

On 2027-01-02, [Wayfinder: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-686) ([ADR 0032](./0032-dynamic-model-catalog-and-runtime-refresh.md), [CDA-695](https://datn-fit-hcmus.atlassian.net/browse/CDA-695)) amended this record:

- **`--offline` forwarding and live model-list refresh** (§1, §3, §10): `coding-agent acp` adds
  `--offline` forwarded to every spawned `coding-agent rpc` child (alongside inherited
  `CODING_AGENT_OFFLINE`) and refuses `--login` combined with `--offline` with exit `2`. Thread
  children share `openSession` Phase 1 + background Phase 2 **Catalog Refresh** with lock-free
  pre-fetch disk `checkedAt` re-reads (requiring entry validity for the active binary) to avoid
  multi-process thundering herds, and re-query `model.list` (`{ refresh: false }`) to update editor
  config options whenever `directoryRevision` increments. See ADR 0032 §§2.3, 4.1, 4.2, 5.1.

## Considered options

- **All threads in one process.** One bad Extension would end every thread (ADR 0025 §1). Rejected.
- **The editor's file and terminal methods.** Our safety rules would not hold. Rejected.
- **Modes for the Approval Policy**, or an "always allow" button. ADR 0001 has neither. Rejected.
- **The detailed text in error replies.** The editor may send it with its telemetry. Rejected.
- **Closing a crashed thread until it is opened again.** The next message is a clear enough wish to
  go on. Rejected.
- **Restarting a crashed Session at once.** It could crash again in a loop, with nobody asking.
  Rejected.
- **Connecting only the servers from our own files.** ACP requires that a stdio server of the editor
  is accepted. Kept only as a fallback.

## Consequences

- One agent serves every editor that speaks ACP, and Coding Agent has no extension of its own to
  keep.
- Each thread costs a process and its own copy of the MCP Servers. In the prototype the `acp`
  process used 76 to 127 MB, and opening a thread took 170 to 200 ms.
- The person can go on with a thread in the TUI and the other way round, one at a time.
- An editor that gets better at showing something, such as live output, needs a small change here
  only.
- `packages/coding-agent/CONTEXT.md` gains **ACP agent**.
- Build tickets are in the epic "Build Stage 6: RPC mode, SDK and ACP".
