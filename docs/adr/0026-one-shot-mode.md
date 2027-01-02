# One-shot mode

Status: accepted

Date: 2026-12-30

## Context

A person or a script often wants one answer from the shell, without opening the Full-screen TUI. Pi
has `pi -p` and `pi --mode json` for this. `coding-agent run` does not serve it: it takes a task
file, writes its result into a folder, saves no Session, and stays as it is for the TerminalBench
Evaluation ([ADR 0005](./0005-terminalbench-evaluation-protocol.md)).

This records decisions of the map [Wayfinder: Stage 6 Group 1, RPC mode, SDK and
ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543):

- [Decide how a program answers Approvals, Extension Dialogs and Project
  Trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-548) settled §3.
- [Decide the command line, process lifecycle and one-shot
  mode](https://datn-fit-hcmus.atlassian.net/browse/CDA-550) settled the rest.
- [Decide MCP Servers sent by an editor and sign-in outside the
  TUI](https://datn-fit-hcmus.atlassian.net/browse/CDA-554) added the wait for MCP Servers (§5).

One-shot mode is a Client of the Session Controller, built by `openSession`. What it shares with RPC
mode is in [ADR 0025](./0025-rpc-mode.md): who answers (ADR 0025 §4), clean standard output, crashes
and telemetry (ADR 0025 §§7.3 to 7.5) and MCP Servers (ADR 0025 §8).

## Decision

### 1. The command

- `coding-agent -p "<prompt>"`, long form `--print`. The prompt comes right after `-p`. A second one
  is a usage error.
- It takes every flag of the TUI except `--resume`, and adds `--allow` (§3) and `--json` (§4.3).
- Without a terminal and without `-p`, `coding-agent` still exits 2, and the message points to `-p`.

### 2. Standard input

- With a prompt, the input follows it in a `<stdin>` block. Without one, the input is the prompt.
  The limit is 10 MiB, as in RPC mode.
- A file or a shell pipe (a FIFO) is read to its end. After 3 s of silence, a line on standard error
  says that we are waiting.
- A socket, which is what Node and Bun programs give a child on macOS and Linux, is left out when it
  is silent for 3 s, and standard error says so. Such a program often never closes it, so waiting
  for the end would hang.
- On Windows every pipe is a FIFO, so there we always wait.

### 3. Allowed tools

- `--allow` names the tools that may run, separated by commas as in `--tools`, or `all`:
  `coding-agent -p "fix the failing test" --allow write,edit,bash`. MCP and Extension tools are
  allowed the same way, by name.
- Without it, one-shot mode only reads. Any other tool that needs an Approval is denied, and the
  model is told that nobody can answer and which flag would allow the tool.
- This is a rule that answers Approvals under `ask`, not `auto-approve`. So it works with a
  Credentials File and with a key exported in the shell. Each decision is recorded as made by a
  rule.
- An allowed `bash` command can read the provider key. The person accepts that by typing the flag,
  and the docs say so.
- The list is never saved in settings.
- An unknown name exits 2 before the run and lists the valid ones. An MCP tool name can only be
  checked once its server answers, so a wrong one there only gives a line on standard error.
- Denied calls do not change the exit code. Standard error ends with, for example,
  `Denied: bash (2), edit (1). To allow them: --allow bash,edit`.

### 4. Output

#### 4.1 Text

- Standard output has only the answer, and only after a run that succeeded. After a failure it stays
  empty, so a script never takes half an answer for a whole one.
- Notices, errors and the resume line go to standard error. Reasoning is not shown at all
  ([ADR 0029](./0029-live-reasoning.md) §4).

#### 4.2 Progress

One line for each Tool Call goes to standard error, only when that is a terminal. Allowed commands
run without asking, so this is the only chance to see one in time.

#### 4.3 `--json`

One object on each line: first `session`, then the Session log entries, and last `result`.

- `session` has the protocol version, our version, the Session id and the Repository Root.
- The entries are those of RPC mode (ADR 0025 §5.7) without the streamed pieces. Reasoning appears
  only inside the finished message.
- `result` has the outcome, the exit code, the text (after a failure too), the denied calls, the
  usage and cost of this call, and the error if there is one. The outcome is `succeeded`, `failed`,
  `cancelled`, `handled` (no run was needed) or `refused` (nothing ran).
- If the Session cannot open, there is only `result`. A wrong flag writes nothing to standard
  output. A missing `result` otherwise means that the process crashed or was forced to stop.

### 5. The run

- A run starts only when each MCP Server has connected or failed (ADR 0025 §8). A server that needs
  sign-in counts as failed.
- The process is finished when the Session is `idle`, so runs that an Extension Command or a
  Follow-up starts are included. The last run gives the answer and the exit code. A prompt that
  starts no run exits 0, or 1 if it fails. An Extension Command that throws counts as failed.
- `ctx.hasUI` is false. Extension Dialogs get their no-answer value at once.
- Project Trust is never asked. When nothing decides it, the repository is untrusted, and standard
  error names what was skipped.
- Commands that need our screen, `/login` and `/logout` are refused with an error.
- The Session is always saved and is listed like any other. `--continue` and `--session <id>` go on
  with it. There is no `--no-session` for now: a CI job with its key in the environment can point
  `CODING_AGENT_HOME` at a temporary folder.

### 6. Endings

| What ends it | What happens first | Exit code |
| --- | --- | --- |
| The run succeeded or failed | the answer or the error, then the resume line | 0 or 1 |
| Nothing ran: a bad flag, a Session open elsewhere, no model or no credentials, a command that needs our screen | the reason on standard error | 2 |
| The reader closes standard output | the run is cancelled | 0 |
| `SIGINT`, `SIGTERM`, `SIGHUP` | the run is cancelled, the last output is sent | 130 |
| A second signal, or 8 s after a signal | nothing more | 130 |
| A crash | a Crash Log and two lines on standard error, no `result` | 70 |

- Except in the last two rows, an open Session is saved and its lock released before the process
  ends. A write error other than a closed reader exits 2.
- The answer or `result` is written first, then the Session gets 8 s to close. After that the
  process ends anyway, with the run's own code and a line on standard error. A slow reader such as
  `less` is not cut off.
- A run started with `nohup` ignores `SIGHUP`. The process checks at start whether the signal was
  already ignored, because adding a handler would otherwise bring it back.
- `--worktree` ends as in RPC mode (ADR 0025 §7.2).

### 7. Amendments to earlier ADRs

- **[ADR 0001](./0001-tool-contracts-and-safety-policy.md) §4, §8**: a rule may answer under `ask`,
  and what an allowed command can read.
- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §6**: the new command.
- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §5.5, §9.1, §9.5, §9.7**:
  `SIGHUP` under `nohup`, the flags, no model, and the resume line on standard error.
- **[ADR 0011](./0011-extensions-api.md) §4.1, §5.5**: notices go to standard error.
- **[ADR 0014](./0014-slash-commands.md) §1.2, §2.1**: commands that need our screen are refused.
- **[ADR 0018](./0018-powershell-tool-and-tool-selection.md) §6**: `--tools` works here too, and
  `--allow` is something else.
- **[ADR 0020](./0020-project-trust.md) §4, §7.2**: Project Trust is never asked.
- **[ADR 0021](./0021-mcp.md) §3.3**: an MCP Server that needs sign-in counts as failed.
- **[ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md) §1.1, §1.3**: the exit codes and
  the 8 s limit.

### 8. Amendments

On 2027-01-02, [Wayfinder: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-686) ([ADR 0032](./0032-dynamic-model-catalog-and-runtime-refresh.md), [CDA-695](https://datn-fit-hcmus.atlassian.net/browse/CDA-695)) amended this record:

- **Model Cache restore and cold-miss `--model` fallback**: **One-shot mode** awaits Phase 1
  **Model Cache** restore at startup without launching background Phase 2 network refreshes, and
  runs one bounded 15s targeted Phase 2 refresh when an explicit `--model` misses on a cold cache
  during an online start. See ADR 0032 §§4.1, 4.2.

## Considered options

- **Extending `coding-agent run`.** Benchmark results depend on it (ADR 0005). Rejected.
- **`auto-approve` in one-shot mode.** It refuses to start with a Credentials File, and on Linux
  when a parent process holds a provider key (ADR 0001 §8), so it would refuse most people on their
  own machine. Rejected.
- **A setting for the allowed tools.** Codex picks write access from a saved decision, so the same
  command can write in one project and not in another. Rejected.
- **Cancelling the run at the first Approval**, as `coding-agent run` does under `ask`. The model
  can often go on without the call. Rejected.
- **Waiting for the end of any standard input**, as Pi does. It hangs when the parent leaves the
  pipe open. Rejected.
- **Printing a partial answer after a failure.** A script would take it for the whole. `--json` has
  it. Rejected.

## Consequences

- One command gives a script an answer, an exit code and, with `--json`, everything that happened.
- A person can open the same Session in the TUI afterwards.
- The JSON output follows the RPC protocol version, so a change there is a change here.
- `packages/coding-agent/CONTEXT.md` gains **One-shot mode**.
- Build tickets are in the epic "Build Stage 6: RPC mode, SDK and ACP".
