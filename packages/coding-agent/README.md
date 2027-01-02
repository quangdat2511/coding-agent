# @coding-agent/coding-agent

The composition root: the `coding-agent` executable that turns a command line into an Agent
Run. The command line, exit codes and files written are its external contract
([ADR 0005 §3](../../docs/adr/0005-terminalbench-evaluation-protocol.md)).

## Running a task

`coding-agent run` resolves the configuration, opens one Agent Run, starts the Coding Task from
the task file, and waits for the Agent Result. `runHeadless` in `src/headless.ts` implements this.
`src/cli.ts` parses the arguments and hardens the process first.

| Agent Result | Exit code |
| --- | --- |
| `succeeded` | 0 |
| `failed` | 1 |
| `cancelled` | 130 |

Pass `--thinking off|low|medium|high|max|default` to choose a Thinking Level for this run.
Omission or `default` uses the Model Provider's default. Explicit unsupported levels exit 2 and
list the supported choices. Headless runs use only this flag to choose a level.

A run that opens no Agent Run exits 2 on a usage or configuration error. An internal error
outside the Agent Run exits 70. A run that exits 0, 1 or 130 has written the three files of
[Files written](#files-written).

The run prints the final assistant message on standard output. On standard error it prints one
line with the outcome and whether the workspace changed, for example
`coding-agent: succeeded; workspace changed: no`. A failed run adds a second line with the failure
code and message. A run cancelled because headless `ask` requires Approval prints that reason.
Every run that settles then prints the tokens and cost of its Model Turns and of
the summary request of each compaction, whatever its outcome, for example
`coding-agent: usage: ↑12k ↓4.1k R8.0k W1.2k $0.042`: ↑ is uncached input, ↓ output, R
cache reads and W cache writes, shown only when above zero. `$` is the cost recorded as `costUsd`
in `result.json` and is left out when that cost is unknown. A run with no Model Turn prints
`↑0 ↓0`, followed by `$0.00` when the model has a Model Cost. Both streams are diagnostic only
([ADR 0005 §3](../../docs/adr/0005-terminalbench-evaluation-protocol.md)), so a write that fails,
for example because the reader of a pipe has gone, does not change the exit code. A provider error or a
file that the model read can carry the credential, so the run replaces the credential value with
`[redacted]` in everything it prints.

## One-shot mode

`coding-agent -p` (`--print`) runs one prompt in a saved Session, prints the answer on standard
output, and exits ([ADR 0026](../../docs/adr/0026-one-shot-mode.md)). You can reopen the Session
later with `--continue` or `--session <id>`, including in the Full-screen TUI. On Windows, run the
compiled `dist\coding-agent.exe` built by `bun run build:executable` instead of `src/cli.ts`.

Before you run it:

- **Allowing everything means that nobody reads each command, and an allowed `bash` command can
  read the provider key.** Commands do not run in a sandbox. Pass `--allow` only for tools you
  would run unseen, or run Coding Agent where nothing can be lost.
- **Other people's text can hold Slash Commands.** A prompt that starts with `/` (even after spaces
  or blank lines) runs as a Slash Command, so `/export` writes a file and `/compact` compacts the
  Session. Put words of your own before untrusted text from an issue, chat, or email.

```text
coding-agent -p "<prompt>"
echo "explain this diff" | coding-agent -p
git diff | coding-agent -p "review this change" --json
coding-agent -p "fix the failing test" --allow write,edit,bash
```

| Option | | |
| --- | --- | --- |
| `-p`, `--print [<prompt>]` | required | the prompt as one argument, or read from standard input when omitted |
| `--allow <list>` | optional | tools that may run without an Approval, separated by commas, or `all`; without it, every Approval is denied |
| `--json` | optional | write `session`, Session log entries (without streamed deltas or progress), and `result` as one JSON object per line on standard output |

One-shot mode accepts every flag of [Running interactively](#running-interactively) except
`--resume`. `--allow` and `--json` work only with `-p`.

**Standard input** is limited to 10 MiB. It must be valid UTF-8; anything else exits 2. With a prompt argument, non-empty standard input follows
it in a `<stdin>` block. Without a prompt argument, standard input is the prompt; an empty pipe or
a terminal exits 2. Files and shell pipes (FIFOs) are read to EOF, with a notice on standard error
after 3 s of silence. On macOS and Linux, a socket that stays silent for 3 s (as Node or Bun often
leave open) is left out with a line on standard error; on Windows every pipe is read to EOF.

**Output.** In text mode, standard output receives only the final answer after a succeeded run, and
stays empty after a failure. Notices, errors, the resume line, denied-call summary, and one
progress line per Tool Call (only when standard error is a terminal) go to standard error. With
`--json`, standard output receives one JSON object per line:

1. `session`: `protocolVersion`, `agent.version`, `sessionId`, and `repoRoot`.
2. Session log entries as in RPC mode (provider `signature` and raw usage removed), without
   streamed pieces (`assistant_content_delta`, `tool_execution_progress`, `verification_progress`).
   Readable reasoning appears only inside `assistant_message_completed`.
3. `result`: `outcome` (`succeeded`, `failed`, `cancelled`, `handled`, or `refused`), `exitCode`,
   `text` (also after a failure), `denied` (`[{ tool, count }]`), `usage` (tokens of this call
   only), optional `costUsd`, and optional `error`.

If the Session cannot open, `--json` writes only `result`. A wrong flag writes nothing to
standard output. A missing `result` otherwise means the process crashed or was forced to stop.

| What ends it | What happens first | Exit code |
| --- | --- | --- |
| Run succeeded or failed | the answer or error (`result` with `--json`), then the resume line on standard error | 0 or 1 |
| Nothing ran (bad flag, Session open elsewhere, no model or credentials, command needing the TUI) | the reason on standard error (`result` with `--json` once flag parsing passed) | 2 |
| Reader closes standard output | with `--json`, the run is cancelled at the next line written; in text mode, the run goes on to its end | 0 |
| `SIGINT`, `SIGTERM`, `SIGHUP` | the run is cancelled, the last output is sent | 130 |
| A second signal, or 8 s after a signal | nothing more | 130 |
| A crash | Crash Log (`entryMode: "one-shot"`) and two lines on standard error, no `result` | 70 |

After writing the answer or `result`, closing the Session gets 8 s; if it hangs, the process exits
with the run's own code and a line on standard error. A slow reader is not cut off before the
answer or `result` is written. Under `nohup`, `SIGHUP` arrives ignored and does not stop the run.
`--worktree` cleans up after a normal end and keeps the Worktree after a signal. A write error
other than a closed reader exits 2.

## Running interactively

`coding-agent` with no command opens the Full-screen TUI. The person types a Coding Task
in the Prompt, watches the Agent Run stream, decides each Approval in the Approval overlay, and
cancels with one key. `runInteractive` in `src/interactive.ts` implements this over the Session that
`openSession` in `src/open-session.ts` builds. `openSession` composes everything from the credentials
to the Session Controller and never touches the terminal, so that Clients without a TUI can use it
too ([ADR 0025 §2](../../docs/adr/0025-rpc-mode.md)). `coding-agent run` does not.

```text
coding-agent [--model <model-reference>] [--provider <provider>] [--thinking <level>] [--repo-root <dir>] [--worktree [name]]
             [-c | --continue | -r | --resume | --session <id>]
             [--extension <path>]... [--no-extensions] [--no-mcp] [--tools <list>]
             [--trust-project | --no-trust-project]
             [--trust-repo-extensions] [--trust-repo-settings]
```

| Option | | |
| --- | --- | --- |
| `--provider <provider>` | optional | treat `--model` as a literal id within this provider |
| `--model <model-reference>` | optional | `<provider>/<model-id>` or a unique bare id. Defaults to [the Session's model](#the-sessions-model) |
| `--thinking <level>` | optional | `off`, `low`, `medium`, `high`, `max`, or `default` for the initial Session opening |
| `--repo-root <dir>` | optional | the Repository Root; defaults to the working directory |
| `--worktree [name]` | optional | work in a git worktree of its own, created or reopened by name |
| `-c`, `--continue` | optional | reopen the newest Session of the Repository Root, or of the Worktree that `--worktree <name>` names |
| `-r`, `--resume` | optional | start a new Session with [the Session picker](#switching-sessions) open |
| `--session <id>` | optional | reopen a Session by its id, or the start of it, from any folder |
| `--extension <path>` | optional | repeatable; load an extension file or directory |
| `--no-extensions` | optional | disable auto-discovery while keeping explicit `--extension <path>` entries |
| `--no-mcp` | optional | start without [MCP](#mcp-servers): no MCP Configuration File is read, no server starts, and `/mcp` is absent |
| `--tools <list>` | optional | select Built-in Tools (comma-separated names or `+name`/`-name` deltas; use `--tools=-...` for leading `-`). Persists across `/reload`, `/new` and `/resume` |
| `--trust-project` | optional | trust the repository for this process, so that its Gated Resources load. Nothing is saved |
| `--no-trust-project` | optional | do not trust the repository for this process, whatever decision is saved |
| `--trust-repo-extensions` | optional | trust only the repository-local extensions under `.coding-agent/extensions/`, for this process |
| `--trust-repo-settings` | optional | trust only the [Repository Settings File](#settings-files), `.coding-agent/settings.json`, for this process |

Interactive mode uses the same [provider credential precedence](#provider-credential) as
`coding-agent run --approval-policy ask`. The options are the base flags shared with `run`, plus
`--worktree`, `--continue`, `--resume`, `--session`, `--no-mcp`, `--trust-project`, `--no-trust-project`,
`--trust-repo-extensions` and `--trust-repo-settings`. `--trust-project` and `--no-trust-project`
together exit 2. Each `--trust-repo-*` flag trusts only its own resource, and neither implies the
other.

Project Trust ([ADR 0020](../../docs/adr/0020-project-trust.md), `src/trust/`) decides whether the
repository's Gated Resources load: the repository Extensions, the Repository Settings File, the
repository [Packages](#settings-files) and the Repository [MCP Configuration File](#mcp-servers).
Repository Packages need full Project Trust: no `--trust-repo-*` flag allows them.
The first rule that matches decides: `--no-trust-project`, `--trust-project`, a `--trust-repo-*` flag
for its own resource, the decision saved in `<CODING_AGENT_HOME>/trust.json` for the Repository
Root, and then `defaultProjectTrust` from the Global Settings File. Under `--worktree`, the decision
of the checkout that started the Session applies. An untrusted or undecided repository loads
none of them, and each skip notice names `/trust` and `--trust-project`. Startup and each
`/reload` read the Trust Store and `defaultProjectTrust` again, so a decision that another process
saved applies at the next `/reload`. `coding-agent run` never reads the Trust Store.

When the repository has a Gated Resource and none of these rules decides, the Trust dialog asks
"Trust this folder?" as soon as the Full-screen TUI opens. It lists what trusting would load, and
the Gated Resources stay unloaded until you choose:

- **Trust** saves `trusted` in `trust.json` and runs `/reload`, so the resources load at once.
- **Trust this session only** loads them for this process and saves nothing, so the next start asks
  again.
- **Do not trust** saves `untrusted`. Coding Agent does not ask again for this repository.
- **Esc** decides later: nothing loads and nothing is saved. `/reload` in the same process does not
  ask again, but the next start does.

A repository with no Gated Resource never asks. If a `/reload` finds a new Gated Resource and there
is no decision, the dialog asks then. `/trust` opens the dialog at any time, also during an Agent
Run, to show the decision or change it. A choice is refused while an Agent Run or a Manual
Compaction runs, and when `trust.json` cannot be written, and then nothing changes. A choice made
during a `/reload`, a Session switch or a sign-in applies when that ends. Coding Agent exits only
after a choice that it is saving is in `trust.json`.

A Model Reference is case-sensitive. A known provider prefix takes
precedence over a bare id. For a literal id such as `google/gemma-4-31b-it:free`, use
`--model openrouter/google/gemma-4-31b-it:free` or pass `--provider openrouter` with the literal id.
`--provider` alone exits 2 with "--provider needs --model". `coding-agent run` requires
`--model` and accepts its
[ADR 0005 §3](../../docs/adr/0005-terminalbench-evaluation-protocol.md) flags plus repeatable
`--extension <path>` and `--skill <path>` (both rejected under `--profile terminalbench`),
`--tools <list>` (accepted under `--profile default`, applying deltas to the seven defaults and
ignoring Settings Files; rejected under `--profile terminalbench`),
`--no-extensions`, `--no-skills`, and `--no-prompt-templates` (no-ops in Headless mode).

- **No `--approval-policy`.** The interactive path always runs under `ask`, because ADR 0004 §6
  selects `auto-approve` only on the headless path. The ancestor check of ADR 0001 §8 applies to
  `auto-approve` only, so this path does not run it. The process is still marked non-dumpable.
- **No `--task-file` and no `--output-dir`.** The Coding Task is typed, and this path writes none of
  `run.json`, `events.jsonl` or `result.json`. It saves a [Session file](#session-files) instead.
- **No `--profile`.** It runs the `default` Run Limits.
- **A terminal is required.** Without one on both standard input and output it exits 2 and points to
  One-shot mode, `coding-agent -p "<prompt>"`, which runs one prompt without the TUI
  ([ADR 0026 §1](../../docs/adr/0026-one-shot-mode.md)).

The interactive path keeps one Session for as long as it runs. Each Coding Task opens a new Agent
Run over the Session's Transcript, so the model sees the earlier Coding Tasks, its work on them and
how each one ended ([ADR 0009](../../docs/adr/0009-multi-prompt-sessions-and-session-resume.md)
§1). Run Limits and Verification apply to each Agent Run, and nothing limits the whole Session.
The system prompt, with the Project Instructions, is built once when the Session is created. An
edit to `AGENTS.md` therefore takes effect only in a new Session. From the first Coding Task on,
the Session is saved in a [Session file](#session-files), and
[`--continue`](#continuing-a-session) or [`--session`](#opening-a-session-by-id) opens it again.

Until the model names it, the Session name is the first non-empty line of the first Coding Task.
When its first Model Turn starts, Coding Agent also asks the model of that turn to name the Session
in at most 6 words (ADR 0009 §4.10). The request runs beside the Agent Run, with no tools and a 30 s
timeout. It counts against no Run Limit and adds nothing to the Session view. Coding Agent requests an output cap of 1,024 tokens for `anthropic` and applies
the model's known Output Limit ([ADR 0004 §2](../../docs/adr/0004-package-apis-and-dependency-direction.md)).
The other providers keep their default, as described in [Model settings](#model-settings).
Coding Agent keeps the first line of the answer, without control characters or quotes, redacted and cut
to 60 characters, and the frame shows it in place of the task's first line.
If the request fails or times out, or the answer is empty or did not end normally (for example, it
reached the output cap), the first line stays the name and no notice is shown. A Quit before the
answer arrives drops the answer. The request uses the model's default reasoning, because no Model
Capability turns reasoning off yet. Only a new Session asks: a Session that `--continue` or
`--session` opens keeps the name it was saved with.

From the moment it creates the Session, the interactive path holds a Session lock, so that only one
process ever writes that Session (ADR 0009 §5). The lock is the file `<id>.lock` in the Repository
Root's sessions folder, `<CODING_AGENT_HOME>/sessions/<folder>/`. `CODING_AGENT_HOME` defaults to
`~/.coding-agent`. `<folder>` is the root's basename, cut to 40 characters, then `-` and 12 hex
digits of the SHA-256 of the canonical root. The folder is created `0700` and the lock `0600`. The
lock holds the process's PID, hostname and boot time, so a lock that a crash left is judged stale
and taken over by the next opener. The lock is released after Quit, after a signal, and at exit.
Headless `coding-agent run` takes no lock.

When another Coding Agent already holds a lock on the same Repository Root, the Session opens with
a notice such as "Another Coding Agent is running in ~/shop (PID 4242, Session "fix login
redirect")." The Session is named once it has a file. When the lock cannot be written, for example
in a read-only home folder, a new Session opens with the notice "Sessions are not saved: <error>"
and goes on in memory.

### The Session's model

At startup Coding Agent chooses the first source that supplies a model (ADR 0009 §9.5):

1. `--model`, with optional `--provider`.
2. The saved selection opened by `--continue` or `--session`. A legacy Session uses its last physical
   Model Turn.
3. The `defaultModel` of the [Effective Settings](#settings-files), for example
   `{"defaultModel":"google/gemini-2.5-flash"}` in the Global Settings File.
4. The saved selection of the most recently active Session with a selection in the Repository Root.
   With `--worktree`, the starting checkout's history is considered when the Worktree has none.

A physical model must be an Available Model with usable provider configuration and Credential
Status `ready`, `keyless` or `failing`. When the chosen source gives no usable model, Coding Agent
tries no other source:

| Source | Problem | Result |
| --- | --- | --- |
| none of them has a model | | opens with no model |
| a saved selection | any | opens with no model, and a notice names the reason |
| `defaultModel` | its model has no credential | opens with no model, and a notice names the reason |
| `defaultModel` | unknown, ambiguous, or a provider configuration that cannot be used | exits 2 and names the file |
| `--model` | any | exits 2 |

With no model, the row under the Prompt reads `No model selected · /login to sign in, /model to
choose`. Coding Tasks and `/compact` are refused until a model is selected. Run `/login`, or export
a provider's environment variable before starting, then choose with `/model` or `Ctrl+L`. No restart
is needed after `/login`. `Ctrl+N` and `Ctrl+R` work meanwhile.

A `defaultModel` that does not resolve is never quoted, because it can be a credential pasted into
the wrong key. The line names the Settings File instead, for example `defaultModel in
/home/ana/.coding-agent/settings.json is not a known model`.

Model flags are checked after the terminal check and before taking a lock or creating a Worktree.
A saved selection is checked under its Session lock. Startup releases the lock on refusal. A
successful CLI override is saved immediately when opening an existing Session. In a new Session,
the first accepted Coding Task saves its selection. `coding-agent run` always requires `--model`.

### The Session's Thinking Level

At initial opening, `--thinking` takes precedence. A resumed Session otherwise uses the last
Model Turn's level, including the provider default. A Session without a Model Turn uses the
selected Scoped Model's level, then `defaultThinkingLevel`, then the provider default. Selecting
a model uses its Scoped Model's level when present and otherwise carries the current level.
Coding Agent explains any adjustment to match the selected model's supported levels.

A level change applies to the next Agent Run. The Session records a level when its Model Turn
starts. `default` omits the level, and `off` explicitly requests that reasoning be turned off
on a model that supports it.

### Continuing a Session

`--continue` (`-c`) reopens the Session with the newest activity in the Repository Root
([ADR 0009](../../docs/adr/0009-multi-prompt-sessions-and-session-resume.md) §9.3). The Session view
is redrawn from the Session file, without the notices of the earlier start. The next Coding Task
carries the Session's Transcript, and the Session goes on in the same file.

The Session keeps the system prompt it was saved with, so an edited `AGENTS.md` does not change it.
Coding Agent rebuilds the prompt, and says so in a notice, only when its own version or commit or
the names of its tools changed, or when the file has no prompt. After a rebuild it also names each
Project Instructions file that it skipped, as a new Session does.

Coding Agent exits 2 before the TUI draws when it cannot reopen the newest Session:

| The newest Session | Message |
| --- | --- |
| does not exist | `No Session to continue in ~/shop` |
| is open in another terminal | names the PID that holds it, and the lock file to delete if no Coding Agent runs under that PID |
| has a damaged file | `The latest Session, "fix login redirect", is damaged. Use --resume to pick another.` |
| was saved by a newer Coding Agent | `The latest Session, 0b8f7a2e, was saved by a newer Coding Agent. Use --resume to pick another.` |
| cannot be locked or read | `The latest Session, "fix login redirect", cannot be opened: <error>` |

When a crash, a kill or a failed write cut off the Session's last Agent Run, Coding Agent closes that
run as it reopens the Session (ADR 0009 §4.8). The Session view shows the run as `interrupted` and
its unfinished Tool Calls as `cancelled`, with a notice. The model is told that the Coding Task was
cut off and that each of those Tool Calls may or may not have run. The next Coding Task then runs as
usual.

In a reopened Session, the Footer shows cumulative Session Usage from the saved Model Turns,
compaction summaries and Cache Warming requests. Its cache hit rate comes from the latest Model
Turn.
`--continue` cannot be combined with `--resume` or `--session`. With `--worktree <name>`, it
reopens the newest Session of that Worktree (see [Worktrees](#worktrees)).

`src/session-list.ts` lists the Sessions of a Repository Root, `src/resume-session.ts` takes the
lock, opens one and words the refusals, `src/interrupted-run.ts` closes a run that was cut off, and
`src/continue-latest.ts` picks the newest Session.

### Opening a Session by id

`--session <id>` reopens the Session with that id from any folder (ADR 0009 §9.2). The id is never a
path: it is a Session id, or its first 4 or more characters, made of hex digits and `-`. It is
matched without case against the `<id>` in Session file names, so the lookup reads names only, and
a full id wins over the longer ids it starts. Anything else exits 2 as a usage error.

Without `--repo-root`, Coding Agent looks in the Repository Root's sessions folder first, and in
every other folder under `<CODING_AGENT_HOME>/sessions/` only when nothing matches there. A Session
found under another root opens in the root its file names, which becomes the Repository Root of the
whole process, so the working directory need not be a usable Repository Root. With `--repo-root`,
only a Session of that root opens, and the refusal names any other root that has the id. A
sessions folder that cannot be read is passed over, except the folder of the root that
`--repo-root` names, which exits 2. The Session then goes on as one that `--continue` reopened.

Coding Agent exits 2 before the TUI draws when it cannot open the Session:

| The id | Message |
| --- | --- |
| matches no Session | `No Session 1a2b in any Repository Root`, or `No Session 1a2b in ~/shop` with `--repo-root` |
| matches Sessions only under roots other than `--repo-root` | `No Session 1a2b in ~/shop. Found in other Repository Roots:`, then the candidates |
| starts several Sessions of the root where it matched | `Session 1a2b is ambiguous. The candidates are:`, then the candidates |
| names a Session whose Repository Root is gone | `Session "fix login redirect" cannot be opened: its Repository Root ~/shop does not exist` |
| names a Session whose Repository Root was in a Worktree that is gone | the same, then `. If branch coding-agent/fix-login still exists, run coding-agent --worktree fix-login --session 0b8f in its repository` |

The candidates are the newest 5, a line each with the short id, the name, the Repository Root and
the last activity, then `and 2 more` when there are more. A held, damaged or newer Session gets the
messages of `--continue`, with `Session "fix login redirect"` in place of `The latest Session, "fix
login redirect",`. `--session` cannot be combined with `--continue` or `--resume`. With
`--worktree <name>`, it looks only in that Worktree's Sessions (see [Worktrees](#worktrees)). Coding
Agent does not check whether the branch in the Worktree message exists, because the Worktree folder
name holds a hash that cannot be mapped back to a repository.

After the TUI closes, after a Quit or a signal, the Session it ended on, which `Ctrl+N` or `Ctrl+R`
may have switched to, prints the command that opens it again when it has a file:

```text
Session "fix login redirect" saved. Resume: coding-agent --session 0b8f7a2e
```

The short id is the first 8 characters of the Session id, or more when another Session under any
root starts with them, so the command works from any folder. A process started with `--worktree`
prints its [Worktree line](#worktrees) instead.

`src/session-id.ts` matches the id, and `src/session-by-id.ts` finds the Session, words the
refusals and the resume line.

### Switching Sessions

With no Coding Task running, two keys switch the TUI to another Session of the same Repository Root
(ADR 0009 §7.3, §8.5). The Session that you leave stays in its Session file, and its lock is released.

- `Ctrl+N` starts a new Session with the same model. If the previous Session has a Session file, a
  notice says that it is in the Session picker.
- `Ctrl+R` opens the Session picker in place of the Session view and the Queue strip. `Enter`
  resumes the selected Session, `Up` and `Down` move, and `Esc` closes the picker.

The picker lists the Sessions newest first, under "Resume a Session in ~/shop · newest first". Each
row shows a mark, the Session name, the last activity, the number of Coding Tasks and the status:

| Mark | Status | `Enter` |
| --- | --- | --- |
| green `●` | this Session | refused |
| amber `●` | open in another terminal, with its PID | refused, and the row is dimmed |
| red `●` | its last run was cut off | resumes it and closes that run |
| `✕` | damaged, or saved by a newer Coding Agent | refused, and the row is dimmed |
| `○` | free | resumes it |

The picker opens on the newest Session that is not the current one. If another terminal opens a
Session after the picker listed it, `Enter` shows "was just opened in another terminal" and dims the
row. A resumed Session takes its saved selection. When the selection is absent or unusable, the
current model stays in memory with a notice that gives the reason. The next accepted Coding Task
saves the retained model. A deliberate selection saves the chosen model immediately. Model flags
apply at the initial opening.

If Follow-ups wait in the Prompt Queue, the first `Ctrl+N` or `Enter` asks first and gives their
number. The second press, as the next key, discards them and switches. During a Coding Task both
keys are refused with a notice.

`--resume` (`-r`) starts a new Session with the picker open. `Esc` closes the picker and leaves you
in that new Session. For a Repository Root with no saved Session, the picker shows "No Sessions to
resume." `--resume` cannot be combined with `--continue` or `--session`. With `--worktree <name>`,
the picker lists that Worktree's Sessions.

`src/session-switcher.ts` takes the new Session's lock and opens it. The Session Controller then
switches to it and releases the previous lock after the previous Session's last line is written.

### Collecting diagnostics

Run `/debug` for a local JSON snapshot in `<CODING_AGENT_HOME>/logs/`. The notice shows
the path and counts of errors, collisions and warnings. Only the newest five Debug Logs
are kept, each at most 1 MiB. Keep these files private.

Use `/bug-report [path]` to write a redacted Markdown file for sharing. Both commands work
during an Agent Run or Manual Compaction and before a Session is saved or a model selected.
The report includes up to 100 diagnostics and a recent Crash Log, with a total limit of
256 KiB. Review the file before sharing it. Free text in crash messages can still be sensitive.

### Packages

`/packages` lists the configured Packages by Package Scope, with each one's status and resource
counts. It works during an Agent Run. Change Packages with `coding-agent packages`, then run
`/reload`. While a reload installs a Package, the bottom border shows it, and Esc or Ctrl+C
cancels the install. The reload then goes on with what is on disk.

### Exporting a Session

`/export [path]` writes the Session as one HTML page that a browser opens without a network
([ADR 0019](../../docs/adr/0019-session-export.md)). It also works during an Agent Run and a Manual
Compaction, because it reads the [Session file](#session-files) and changes nothing in the Session.

- Everything after `/export` is the path, spaces included. It is absolute, or relative to the folder
  Coding Agent was started in, and must end in `.html` or `.htm`. Without one, the page is
  `coding-agent-session-<id>.html` in that folder. A missing parent folder is created.
- An existing file at the path is replaced, and the page is `0600`.
- The page shows what the Session view shows after a resume, with the rows that loaded Extensions
  draw. An Agent Run that has not ended appears as far as it is saved. Cache Warming notices are left
  out, but their cost is in the page's Usage.
- The model's reasoning is expanded at first. "Collapse thinking" at the top of the page turns all of
  it into one "▸ thinking" line for each message, and "Expand thinking" shows it again. The page has
  no script, and a Session without reasoning has no button.
- Provider credentials appear as `[redacted]`. The page still holds what the model read and wrote,
  so read it before you share it.
- Before the first Coding Task there is no Session file, so nothing is written.
- While a Coding Task is starting, for example while a [Virtual Model](#virtual-models) picks a model,
  the export is refused. It works again once the Agent Run has started.
- A Session that is not being saved, for example after a write to its file failed, is refused: the
  page would miss the Coding Tasks that are only in memory.

`src/session-export.ts` writes the page, and the `session.export` Action calls it. To export a
Session without opening it, use [`coding-agent export`](#exporting-a-saved-session).

### Worktrees

`--worktree [name]` starts the Session in a Worktree: a git worktree that Coding Agent creates on a
branch of its own, so the agent's work stays apart from your checkout
([ADR 0009](../../docs/adr/0009-multi-prompt-sessions-and-session-resume.md) §6). The Worktree is
`<CODING_AGENT_HOME>/worktrees/<folder>/<name>/`, on the branch `coding-agent/<name>`. `<folder>`
is keyed by the repository's shared git directory (`git rev-parse --git-common-dir`), so the main
checkout and every linked worktree of one repository share it. Coding Agent creates `worktrees/`
and `<folder>` `0700`, and git creates the Worktree folder.

- A name is 1 to 40 lowercase letters, digits and `-`, and starts and ends with a letter or digit.
  Windows device names such as `con` and `nul` are refused. Without a name, Coding Agent generates
  one such as `bold-oak-a3f2`.
- If the Worktree exists, Coding Agent reopens it as it is. If only its branch exists, Coding Agent
  recreates the Worktree on that branch. Otherwise it creates both from the HEAD of the checkout it
  started in, with no fetch. Uncommitted changes in that checkout are not in the new Worktree.
- The Session's Repository Root is the given `--repo-root` at the same place inside the Worktree:
  `--repo-root packages/ai --worktree` works in `<worktree>/packages/ai`. If that folder does not
  exist in the Worktree, because it is untracked or ignored, Coding Agent removes what this start
  created and exits 2. If a signal cancels startup before this check finishes, the Worktree
  and branch are kept. Run `coding-agent --worktree <name>` from the repository top level to
  reopen the checkout without the missing subfolder.
- Outside a git working tree, in a bare repository, in a repository with no commits, without git
  on `PATH`, or with git older than 2.31, Coding Agent exits 2 before the TUI draws.
- The Session view opens with a notice that says whether the Worktree was created, recreated or
  reopened. The system prompt names the Worktree only as its working directory.
- Coding Agent runs every git command for a Worktree without the provider credentials, so a
  `post-checkout` hook cannot read them. If the hook fails, git still created the Worktree, so
  Coding Agent opens it and adds the hook's exit code to the notice.
- If two starts create one name at once, the one that loses reopens the other's Worktree. A start
  that finds a Worktree that another start is still checking out waits, for up to 60 seconds, until
  the checkout is done. A signal during `git worktree add` ends the start there.

A new or recreated Worktree gets copies of the gitignored files that you list in a
`.worktreeinclude` file, such as `.env`, so the agent can run the project there. Coding Agent reads
`.worktreeinclude` from the top level of the checkout it started in, also when `--repo-root` is a
subfolder. No settings file is needed.

```gitignore
# .worktreeinclude, in gitignore syntax
/.env
/config/local.json
```

- git does the matching: `git ls-files --others --ignored --exclude-from=.worktreeinclude`. Coding
  Agent keeps only the files that `git check-ignore` says the repository ignores, so an untracked
  file that is not ignored is never copied.
- The Worktree must ignore each copy too. Commit the `.gitignore` rule first: a rule that is only
  in your checkout is not in the Worktree, so Coding Agent removes that copy and the notice says
  "the Worktree does not ignore it". This keeps a `.env` out of `git add -A` in the Worktree.
- An unanchored pattern such as `*.env` also matches inside ignored folders such as
  `node_modules/`. Write `/.env` to match the top level only. The walk enters ignored folders, so
  it takes time on a big tree.
- Coding Agent copies the files once, when it creates or recreates the Worktree. It copies nothing
  when it reopens one, so a file that you deleted in the Worktree stays deleted.
- A path with a symbolic link or a Windows junction in it, in the checkout or in the Worktree, is
  skipped. A file that exists in the Worktree is never overwritten. The copy keeps the permission
  bits, so a `0600` `.env` stays `0600`. There is no size or count limit: a listed folder is copied
  whole.
- A failed copy does not stop the start. The notice gives the count and the first failure:
  "Copied 2 files from .worktreeinclude; could not copy config/local.json: permission denied".
- Ctrl+C stops the copy and preserves the Worktree and its branch. Reopening skips the copy,
  so check for missing files before continuing.
- Nothing else is set up. Install dependencies with `bun install`, which the agent asks Approval
  for.

`src/worktree-include.ts` implements the copy.

When you quit, Coding Agent removes the Worktree with `git worktree remove` and deletes
`coding-agent/<name>`, but only when nothing in them would be lost (ADR 0009 §6.8):

- `git status --porcelain` in the Worktree is empty, so there are no uncommitted changes and no
  untracked files.
- Every commit on HEAD and on `coding-agent/<name>` is also on another branch, a tag or a
  remote-tracking branch.
- No other Coding Agent holds a Session lock on a Repository Root in the Worktree.

Otherwise the Worktree and its branch both stay, with no prompt. Coding Agent never deletes any
other branch, even one that is checked out in the Worktree. Ignored files, such as `.env` or
`node_modules`, go with a removed Worktree. After the TUI closes, Coding Agent prints one line:

```text
Worktree fix-login removed: nothing in it would be lost
Worktree kept at ~/.coding-agent/worktrees/shop-30e2dbfba9ad/fix-login (branch coding-agent/fix-login): untracked files. Resume: coding-agent --worktree fix-login --continue
```

The reason is the first one found: uncommitted changes, untracked files, commits on no other branch,
another Coding Agent in it, or the error of the removal. A signal, a crash or a failed removal keeps
the Worktree, and cleanup never changes the exit code.

A Worktree is a Repository Root of its own, with its own Sessions, and the main checkout's list never
shows them (ADR 0009 §6.10). To resume them, give `--worktree <name>` with a Session flag, or start
Coding Agent inside the Worktree:

- `coding-agent --worktree fix-login --continue` reopens the newest Session of the Worktree.
- `coding-agent --worktree fix-login --resume` opens the Session picker on the Worktree's Sessions.
- `coding-agent --worktree fix-login --session 0b8f` looks for the id only in the Worktree's
  Sessions. An id that only another root has exits 2 and names that root.

With a Session flag, `--worktree` reopens the Worktree, or recreates it from its kept branch, as a
plain start does. It never creates a fresh Worktree to continue an old conversation in: when the
folder and the branch `coding-agent/<name>` are both gone, Coding Agent exits 2 with "No worktree
fix-login to resume: its folder and branch are gone" and creates nothing. `--worktree` with no name
and a Session flag is a usage error, because a generated name is a new Worktree. The Session flag
picks its Session once the Worktree is open, so a refusal such as "No Session to continue" comes
after the check for a terminal and leaves a recreated Worktree in place.

The Sessions are filed by the Worktree's path, so a new Worktree at the path of a removed one lists
that path's earlier Sessions. A second terminal can open the same name at the same time. It gets the
notice "Another Coding Agent is running in ..." as on any shared Repository Root.

While it removes a Worktree, Coding Agent holds the removal guard `<folder>/<name>.removing`
(ADR 0009 §6.9). Every Coding Agent whose Repository Root is under
`<CODING_AGENT_HOME>/worktrees/` takes its Session lock and then waits while the guard's owner is
alive. After 1 second it prints "Waiting for Coding Agent PID 4242 to finish removing worktree
fix-login" to standard error. A `--worktree` start then creates the Worktree again. Coding Agent
started inside a Worktree without `--worktree`, or opening one of its Sessions with `--session`,
treats it as a plain Repository Root and never removes it.

`src/worktree.ts` and `src/worktree-removal.ts` implement this.

A crash or a signal leaves its Worktree, and nothing sweeps them later. To list the Worktrees of a repository, run `git worktree list` in it. To remove one by hand, run this in the
repository:

```sh
git worktree remove ~/.coding-agent/worktrees/<folder>/<name>
git branch -D coding-agent/<name>
```

If git refuses because the Worktree has changes that you do not need, add `--force`. Delete the
branch only when its commits are on another branch or you do not need them.

A frame surrounds the Full-screen TUI. The left side of its top border shows the Repository Root
(using `~` for your home directory), the current Git branch and the Session name, as in
`~/shop (main) · Fix login`. The branch updates when the checkout changes, shows `(detached)` for
detached HEAD and is omitted outside Git. An unnamed Session omits the separator and name.
On the right, it shows a spinner with
`running · turn 2/4` during an Agent Run, a spinner with `compacting` during Manual Compaction,
a spinner with the command name, such as `/wait +1`, while only Extension Commands run,
an amber `! waiting` while Follow-ups wait, or `● idle`. An Extension can replace `running` with
a working message. Inside the frame, the Session view is above a separator and the Prompt, marked
`›`. The bottom border shows the key hints of the current mode, and on the right the
counts of the Prompt Queue, such as `2 steer · 2 next`. On macOS the hints use key symbols (`⏎`,
`⌥`, `⇧`, `⌃`). Elsewhere they use words. The TUI reads the Windows key set on Windows and under
WSL, and the standard set elsewhere
([ADR 0009](../../docs/adr/0009-multi-prompt-sessions-and-session-resume.md) §8.7).

While a Coding Task runs, you can keep typing. `Enter` queues the text as a Steer, a message that
the running Coding Task takes before its next Model Turn. `Alt+Enter` (`Ctrl+Q` on Windows and
WSL) queues it as a Follow-up, a Coding Task that runs as the next Agent Run once this one
succeeds. Each waiting item shows in the Queue strip between the Session view and the Prompt, with
a violet `STEER` or an aqua `NEXT` badge. The strip shows at most 6 items and counts the rest. The
Prompt Queue lives in memory only.

After a Coding Task fails, is cancelled or reaches a Run Limit, nothing starts by itself. The
Follow-ups show an amber `WAIT` badge under a row that says why. The Steers the run did not take
become Follow-ups at the head of the queue. Your next Coding Task runs first, and the Follow-ups
move on once it succeeds. If a Follow-up's Agent Run cannot open, the Follow-up goes back to the
head of the queue and a Session notice gives the reason.

To act on a waiting item, press `Shift+Up` at the Prompt. This starts the Queue selection mode on
the item nearest the Prompt. The selected row expands to its full text. `Up` and `Down` move the
selection, and `Down` past the last item returns to the Prompt, which keeps its draft. In the mode:

- `Enter` sends the selected Follow-up now. During a Coding Task it becomes a Steer behind the other
  Steers. With none, it runs at once, ahead of the other Follow-ups. A Steer already goes before
  the next Model Turn, so `Enter` on a Steer changes nothing.
- `e` edits the item in its row, after the word `edit`. `Enter` saves the new text, `Shift+Enter`
  starts a line and `Esc` keeps the old text. While you edit an item, no Agent Run takes it or
  starts it, so the queue waits for you.
- `d` deletes the item.

`Alt+Up` (`Alt+Q` on Windows and WSL) puts every waiting item back in the Prompt, Steers first,
ahead of your draft and separated by blank lines. If the run takes an item, or a Follow-up starts,
before your action arrives, the action is refused and the bottom border says so. A notice also
says when the run takes the selected Steer or the selected Follow-up starts. For half a second
after that, keys other than `Page Up`, `Page Down` and `Ctrl+C` do nothing, so a key meant for the
item that left does not act on the item that took its place. `Ctrl+C` still cancels the run, and
`Esc` does not, even when the mode ended because the queue emptied.

The Session Controller carries out what the Full-screen TUI asks for and refuses what it cannot do.
The TUI shows each refusal in amber in the bottom border, in place of the key hints, until the
next key. A Coding Task whose Agent Run cannot open is refused with the reason, and its text goes
back to the start of the Prompt.

Use the mouse wheel or `PgUp` and `PgDn` to scroll the Session view. In Windows Terminal, hold
`Shift` while dragging to select text. With the default key bindings, `Ctrl+C` and `Ctrl+Shift+C`
copy the selection. Without a selection, `Ctrl+C` reaches the Full-screen TUI as the cancel key.
For right-click copying, keep `Shift` held so Windows Terminal handles the click. Its default
right-click action copies the selection when `copyOnSelect` is off. If `copyOnSelect` is on,
selecting already copies the text. Other terminals may use a different selection modifier. See
[Windows Terminal selection](https://learn.microsoft.com/en-us/windows/terminal/selection) and
[copy bindings](https://learn.microsoft.com/en-us/windows/terminal/customize-settings/actions#copy).

| Key or signal | While a Coding Task runs | With none |
| --- | --- | --- |
| `Enter` | queues the Prompt's text as a Steer | runs the Prompt's text as a Coding Task |
| `Alt+Enter`, or `Ctrl+Q` on Windows and WSL | queues the Prompt's text as a Follow-up | runs the Prompt's text as a Coding Task |
| `Shift+Enter` or `Ctrl+J` | starts a new line in the Prompt | starts a new line in the Prompt |
| `Shift+Up` | starts the Queue selection mode | starts the Queue selection mode |
| `Alt+Up`, or `Alt+Q` on Windows and WSL | puts the queue back in the Prompt | puts the queue back in the Prompt |
| `Esc` or `Ctrl+C` | cancels the Agent Run shown | while an Extension Command runs, cancels it and anything about to start, and a second press, as the next key, asks to quit if it still runs; otherwise the first press asks to press again and gives the number of waiting Follow-ups that Quit discards; a second press, as the next key, quits |
| `Ctrl+N` | refused with a notice | starts a new Session; with Follow-ups waiting, the first press asks first |
| `Ctrl+R` | refused with a notice | opens the Session picker |
| `Ctrl+L` | opens the physical Model selector | opens the physical Model selector |
| `Ctrl+P` | selects the next Scoped Model for the next Agent Run | selects the next Scoped Model |
| `Alt+P` | selects the previous Scoped Model for the next Agent Run | selects the previous Scoped Model |
| `Alt+L` | opens the Scoped Models list | opens the Scoped Models list |
| `Ctrl+T` | opens Thinking Level mode for the next Agent Run | opens Thinking Level mode |
| `Shift+Tab` | steps the Thinking Level for the next Agent Run | steps the selected Thinking Level |
| `Ctrl+O` | shows or hides the output of every Tool Call and the notes of every compaction row | shows or hides the output of every Tool Call and the notes of every compaction row |
| `Alt+T` | shows the model's reasoning or collapses it to one line | shows the model's reasoning or collapses it to one line |
| `Enter`, `Up`, `Down` and `Esc` in the Session picker | the picker does not open during a run | resumes the selected Session, moves, closes the picker |
| `Esc` in the Queue selection mode or an edit | leaves the mode only | leaves the mode only |
| `Ctrl+C` in the Queue selection mode or an edit | cancels the Agent Run shown | as at the Prompt: cancels a running Extension Command, otherwise a Quit press |
| `SIGINT`, `SIGTERM` or `SIGHUP` | cancels the active Agent Run, discards the Prompt Queue, waits for the run to settle, then unmounts and releases the Session lock | discards the Prompt Queue, unmounts and releases the Session lock |

The table lists the default keys. The hints on the bottom border show the first key of each action
as you have bound it, and leave out an action you unbound. `/hotkeys` lists every key in effect in
the Session view, also during an Agent Run. See [Keybindings File](#keybindings-file) to change the
keys. The Session view places the selected model below the Prompt, labeled `Selected:` while idle
or `Now:` and `Next:` during a run. `/model [reference]` selects an exact Available Model or opens
the selector with the reference as its search query.

With [`scopedModels`](#settings-files) in a Settings File, a row under the selected model shows your place
among the models that can be used now, such as `scope 2/3 (1 skipped)`, or `scope outside`. `Ctrl+P`
and `Alt+P` go to the next and previous one, wrap around, and keep the Prompt's text. In a terminal
with the kitty keyboard protocol `Ctrl+Shift+P` also goes back, except on Windows and WSL. `Alt+L`
or `/scoped-models` opens a read-only list of every entry in file order, with its Thinking Level and
the reason a skipped one is skipped. In a terminal too short for the whole reason, `PageUp` and
`PageDown` scroll it. The Model selector shows the same models in a group at the top.
To change the list, edit the Settings File and run `/reload`.

`/thinking [level|default]` opens Thinking Level mode without an argument, or sets the named
level for the next Agent Run. The mode shows the provider default and the levels declared for
the selected model. Use Up and Down to move, Enter to apply, or Esc to close. Shift+Tab steps
through `default` and the declared levels, skips `off`, and returns to `default` from `off`.
Select `off` explicitly in the mode or with `/thinking off` when the model supports it. The
active Agent Run keeps the level it started with.

Tool Call outputs and compaction notes start collapsed to one summary row, and the model's reasoning
starts shown. A collapsed row names the key that shows it, as you have bound it, and names none when
you unbound the action. The hint of `Ctrl+O` is on the bottom border while the Session view holds a
Tool Call or compaction notes. `Alt+T` has no hint there. Unbinding `details.toggle` or
`thinking.toggle` leaves what it has collapsed with no key to show it, also after a `/reload`.

Reasoning streams while the model thinks, before its answer, and a resumed Session shows it again.
Coding Agent asks the Claude and Gemini models that can send it, and shows what other models send
unasked. Models used directly from OpenAI or xAI show none. `coding-agent run` neither asks for
reasoning nor streams it.

On POSIX, closing the terminal can send `SIGHUP`. A second signal or an interactive shutdown
that takes 8 seconds forces exit 130. If the terminal disconnects during a write, Coding Agent
exits silently with 130. Windows can end the process directly without running exit hooks.

An internal crash exits with 70 and reports the location of a local Crash Log on standard error
when possible. Coding Agent keeps up to 20 redacted JSON files under `<CODING_AGENT_HOME>/logs/`,
each at most 64 KiB. Review error messages for private text before sharing a log.

| Exit code | Meaning |
| --- | --- |
| 0 | quit with two presses of the cancel key |
| 130 | ended by a signal or a disconnected terminal |
| 2 | invalid invocation or configuration, a Session that `--continue` or `--session` cannot reopen, a system prompt that cannot be built, or no terminal; nothing was opened |
| 70 | internal Coding Agent error |

A cancel names the Agent Run the TUI showed when the key was pressed. A cancel for a run that has
already settled changes nothing. Everything the TUI asks for while the run waits for an Agent Run
to settle after a signal is refused, and the signal's name is the cancellation reason in the
Session view.

The TUI shows the outcome of every Agent Run, a failed one included, and none of them changes
the exit code: it describes how the run ended, not what the Coding Task achieved.

The Session Controller reads a snapshot of the Agent Run and follows its Run Events from the
snapshot's last sequence, before it dispatches `start`, so no event is lost in between (ADR 0002
§7). A failure while showing one event never reaches the Agent Run: that event is lost from the
display, with a notice. A draw that fails gets no notice, because a terminal that cannot draw the
Session view cannot draw a notice either, and the next draw shows the whole model again. An event
stream that fails ends the display's following of that Agent Run with a notice, but the Agent Run
still counts as running until it settles. The Session is then no longer saved, because its Session
file lacks events that the Transcript needs. Every provider credential is replaced by `[redacted]`
in everything the Session view shows.

The interactive path registers the selected Built-in Tools (the seven defaults unless changed by
`defaultTools` or `--tools`, plus opt-in `powershell` on Windows) and the same Verification Policy
as `coding-agent run`, and loaded [Extensions](#extensions) can add to or change the tools. Under
`ask`, every `write`, `edit`, `bash` and `powershell` Tool Call waits for an Approval in the
overlay, as does every `mutating` Extension Tool; `read`, `grep`, `find` and `ls` are read-only and
never do. Once the TUI is up, it
fetches the [Managed binaries](#managed-binaries) in the background. The Verification command is the one of
[Verification command](#verification-command): `CODING_AGENT_VERIFICATION_COMMAND`, or none.

The [demo](demo/README.md) runs the named task through this path against a live provider, with one
Approval allowed in the overlay and one cancellation, and `demo/interactive-path.cast` is the
terminal recording of that run (ADR 0006 §6 item 6). The recording is checked by
`tests/demo-recording.test.ts`, and it is made again only by a person with a provider key.

### Session files

Each Session of the interactive path is saved in one file, beside its lock in the Repository Root's
sessions folder: `~/.coding-agent/sessions/<folder>/<time>_<id>.jsonl`, or under `CODING_AGENT_HOME`
when it is set. `<time>` is when the Session was created, in UTC, with `:` and `.` replaced by `-`.
The file is created when the first Coding Task starts, so a Session that ends before one leaves no
file.

**To delete a Session, delete its file.** Nothing else deletes a Session file. The file holds what
the model read and wrote, so it is created `0600`. Windows has no such modes, so there the
permissions of your user profile protect it. No provider credential set in the environment is
written: each appears as `[redacted]`.

Each line is a JSON object with a `schemaVersion`, a `record` and an ISO 8601 time
([ADR 0009 §4](../../docs/adr/0009-multi-prompt-sessions-and-session-resume.md)). `src/session-file.ts`
writes them. The `schemaVersion` is 2 on the `compaction` record and on the `event` lines of
`compaction_started` and `compaction_completed`, and 1 on every other line, so a Session that never
compacted stays readable by an older Coding Agent. The lines of the model selection and of the
Coding Tasks are version 3. A `compaction_completed` line or a `compaction` record whose outcome is
`pruned` is version 4, so an older Coding Agent refuses to resume a Session that pruned instead of
sending the original Tool Results again
([ADR 0013 §18.7](../../docs/adr/0013-context-compaction.md)):

| `record` | Content |
| --- | --- |
| `header` | the first line: `sessionId`, `createdAt` and the canonical `repoRoot` |
| `system_prompt` | `text`, which every Agent Run of the Session starts from, the `version` and `commit` of the Coding Agent that built it, and the sorted names of its `tools` |
| `name` | the Session `name` the model gave, and the `usage` of the naming request when the provider reported it. The latest `name` record wins |
| `event` | one Run Event, in the envelope of [`events.jsonl`](#files-written) and without the same three types. Unlike there, a Tool Result keeps its `details`, from which an edit's diff can be drawn again |
| `reasoning` | the reasoning that streamed for one Assistant Message, just before its `assistant_message_completed`, also when the message was cancelled or failed. A blank line joins several Reasoning Blocks |
| `extension_entry` | state that an [Extension](#extensions) saved: the `extension` id, its `customType` and `data` |
| `interrupted` | what closes an Agent Run that was cut off, added when the Session is reopened: its `runId`, one entry in `toolResults` for each Tool Call that had no result, and the `outcomeNote` for the model |
| `compaction` | the end of a Manual Compaction, whatever its outcome: the data of `compaction_completed`, that is `compactionId`, `outcome`, the `summary` and `cutPoint` when it completed, the `prunedToolResults` when it pruned, the `failure` when it failed, and its `usage` and `details` |

Each line is appended as its event arrives, without an fsync, so a killed process loses at most the
line being written. On Windows, where an antivirus or an indexer can hold the file for a moment, a
write is tried again up to 3 times over about 100 ms. When a write still fails, for example on a
full disk or because the file was deleted, the Session view shows the notice "This Session is no
longer saved: <error>". The Session then goes on in memory, keeps its lock, and writes nothing more
to the file. A Session that could not take its lock writes no file at all.

`src/saved-session.ts` reads the file. It skips a line with an unknown `record`. A malformed last
line is what a killed process left: it is ignored, and a reopened Session drops it before it appends
its first line. A malformed line anywhere else makes the file damaged, and a `schemaVersion` above 4
makes it newer. Neither is ever written to.

`src/session-transcript.ts` derives the Transcript of a reopened Session by a fold over the file in
file order: each Agent Run continues the Transcript before it, and each completed compaction, in a
run or in a `compaction` record, replaces the Transcript with its summary and the messages from its
`cutPoint` on. A compaction that cannot be applied refuses the resume as damaged, because skipping it
would send the replaced messages again. The listing reads lines without folding them, so it shows
such a Session as usable until its resume is refused. Only a bug or a hand edit writes such a line.

## Driving a Session from a program

`coding-agent rpc` runs RPC mode, in which a program in any language drives one Session over standard
input and output. [Driving Coding Agent over RPC](docs/rpc.md) has the protocol, what to watch out for,
the exit codes and a [Python example](examples/rpc.py).

It takes every flag of the TUI except `--resume`, which opens the Session picker, and connects to
[MCP Servers](#mcp-servers) like the TUI.

## Settings Files

Coding Agent reads up to two Settings Files, each holding one JSON object
([ADR 0016](../../docs/adr/0016-settings-manager.md)):

- The **Global Settings File** is your own: `~/.coding-agent/settings.json`, or `settings.json` in
  `CODING_AGENT_HOME` when that variable is set. Every entry point reads it.
- The **Repository Settings File** is `.coding-agent/settings.json` in the Repository Root, which
  under `--worktree` is the Worktree. The interactive path and `coding-agent rpc` read it, and only
  in a repository that [Project Trust](#running-interactively) trusts, or with
  `--trust-repo-settings`. Otherwise the Session view says that the file was skipped.
  `coding-agent run` never looks for it.

Settings usually take the first valid value of the environment variable, the trusted Repository
Settings File, the Global Settings File and the default. `defaultTools` composes its values across
files. Together these resolved values form the Effective Settings.

| Key | Values | Default | Variable | Repository | Takes effect |
| --- | --- | --- | --- | --- | --- |
| `cacheWarming` | `off`, `streaming`, `idle` | `idle` | `CODING_AGENT_CACHE_WARMING` | no | at once |
| `notices.cacheWarming` | boolean | `false` | `CODING_AGENT_CACHE_WARMING_NOTICES` | yes | at once |
| `steeringMode`, `followUpMode` | `one-at-a-time`, `all` | `one-at-a-time` | | yes | at the next boundary |
| [`compaction.*`](#compaction-settings) | | | `CODING_AGENT_COMPACTION` for `enabled`, `CODING_AGENT_COMPACTION_PRUNING` for `toolResultPruning` | no | in the next Agent Run |
| [`retry.*`](#transport-retry-settings) | | | | no | in the next Agent Run |
| `defaultModel` | a Model Reference | none | | yes | at the next start |
| `defaultThinkingLevel` | `off`, `low`, `medium`, `high`, `max` | none | | yes | at the next Session opening without a Model Turn |
| `scopedModels` | Model References, or objects with `model` and `thinkingLevel` | `[]` | | yes | at once |
| `packages` | Package Sources, or objects with `source` and optional `autoload`, `extensions`, `skills`, `prompts` | `[]` | | yes | at the next start or `/reload` |
| `defaultProjectTrust` | `ask`, `always`, `never` | `ask` | | no | at the next start or `/reload` |
| `defaultTools` | Built-in Tool names, or a list of `+name` and `-name` entries | `read`, `grep`, `find`, `ls`, `write`, `edit`, `bash` | | yes | after loading Settings Files |
| `enableInstallTelemetry` | boolean | `true` | `CODING_AGENT_TELEMETRY` | no | in the next Agent Run |
| `enableLocalTelemetryTrace` | boolean | `false` | `CODING_AGENT_TELEMETRY_TRACE` | no | in the next Agent Run |

Both Telemetry variables accept `true`, `1`, `yes`, `false`, `0` or `no`, ignoring case and surrounding
whitespace. Blank values leave the setting unchanged. Interactive OpenRouter requests identify
Coding Agent through attribution headers by default. Set `CODING_AGENT_TELEMETRY=0` to omit
those defaults. Explicit provider headers still take precedence. `CODING_AGENT_OFFLINE=1` suppresses
startup reporting only within Telemetry. This build has no install reporter.
Headless runs ignore both settings and send no automatic attribution headers.

`enableLocalTelemetryTrace` writes a Local Telemetry Trace: one redacted JSON line for each settled
Telemetry Span, in `<CODING_AGENT_HOME>/logs/telemetry-*.jsonl`. The file is created with the first
settled span, stops growing at 10 MiB, and only the newest 10 are kept. Set
`CODING_AGENT_TELEMETRY_FILE` to a path to append to that file instead. A relative path resolves
against the working directory and its folder must exist. The variable turns the trace on by itself
unless `CODING_AGENT_TELEMETRY_TRACE=0` is set. A path that names a folder, a file that cannot be
read and written, and one that already holds 10 MiB are reported in the Debug Log, and nothing is
traced. Processes that share the file do not wait for each other, so it can pass 10 MiB by a line
for each of them. A later write error ends the trace without a message. `/debug` shows whether the
trace is on and where it is written. `coding-agent run` never writes one.

`defaultThinkingLevel` and `scopedModels` help choose [the Session's Thinking Level](#the-sessions-thinking-level). `coding-agent run` ignores both.

A Scoped Model that cannot be used now stays in the list and is skipped. One startup notice names, by
position, the entries that are not valid, are not a known model, name more than one model or repeat an
earlier entry. `/reload` checks the entries again, so an entry works once its Extension registers the
model. While that model is gone, the entry never moves to another provider's model. `scopedModels` never chooses the model that a Session starts with.

`packages` lists the Packages to load ([ADR 0030](../../docs/adr/0030-package-manager.md)). Coding Agent
does not install or load them yet. Both files apply together, so their lists are read apart, not
merged. An entry that is not valid is skipped, and one notice for each file names the skipped
positions. `autoload: false` is valid only in the Repository Settings File. Extensions cannot read
the setting.

`defaultProjectTrust` decides for a repository that has no flag and no saved decision. With `ask`,
the repository stays untrusted until you answer the [Trust dialog](#running-interactively).

`defaultTools` starts with the seven defaults. An explicit list replaces the selection, and `[]`
clears it. A list of `+name` and `-name` entries applies changes to the previous tier. For example,
Global `["-bash"]` followed by trusted Repository `["+powershell"]` composes a list with `powershell` and without `bash`.
Use the exact Built-in Tool names from the defaults or `powershell`. Invalid entries skip the whole
tier. The Tools section of `/settings` shows the valid lists in file order and the effective list in
registry order. Edit the setting in the file, or override it for the process with `--tools` (use
`--tools=-bash,+powershell` when the value starts with `-`). On Linux and macOS, `powershell` from
a Settings File is omitted with a Session notice (`["-bash", "+powershell"]` leaves no shell and
suggests `--tools=+bash`), and `--tools` enabling `powershell` exits 2. On Windows, `powershell`
stays registered without a startup binary probe. This selection is exposed through
`api.getSettings().defaultTools`. `coding-agent run` ignores `defaultTools` from Settings Files and
gives Extensions the seven defaults.

A repository cannot set a key marked "no", because such a key could cost you money or, for
`defaultProjectTrust`, let a repository trust itself. Coding Agent ignores it there with a notice. It ignores a key that it does not know, so a file written for a
newer build still works.

One Settings Manager (`src/settings/manager.ts`) holds the Effective Settings while the interactive
path runs. It reads the files at startup, and Ctrl+N and Ctrl+R do not read them again. `/reload`
reads them again first, before the Extensions, so an Extension that loads again reads the new
values. Quit waits until every change is written.

If a file cannot be used at a `/reload`, the Settings Manager keeps the values that it loaded last
from that file and writes no change to it. The Session view shows one notice, for example "Could
not reload settings.json: it is not valid JSON. Keeping its last loaded values.", and the reload
goes on. After you repair the file, the next `/reload` reads it and writes to it again.

`/settings` shows each setting with its value in every tier, and works during an Agent Run too. It
changes a setting in the Global Settings File, or in a trusted Repository Settings File if the
Repository column says yes. The last column says when a change takes effect. `scopedModels` and
`packages` are read-only there: edit them in the file. A change that a variable or the Repository Settings File still
overrides is saved, and the view says what overrides it. A change to a file that Coding Agent could
not load applies until Quit, but the file stays as it is. If a write fails for another reason, such
as a missing permission, the setting goes back to its last saved value. The TUI reads and changes
the settings only through the `settings.get` and `settings.update` Actions of the Session
Controller, and `src/settings/update.ts` holds the rules of a change.

A missing file counts as an empty object. If a file is not valid JSON, is not a JSON object, or
cannot be read, Coding Agent ignores the whole file:

- On the interactive path, the start goes on, and the Session view shows one notice, for example
  "Ignored settings.json: it is not valid JSON. Using the default values."
- `coding-agent run` exits 2 before any Agent Run opens. One line on standard error names the path,
  for example `coding-agent: invalid configuration: /home/ana/.coding-agent/settings.json is not
  valid JSON`. Nobody reads a notice in an unattended run. It checks the file, then the `compaction`
  keys and `CODING_AGENT_COMPACTION`, then the `retry` keys, and ignores every other key, even an
  invalid one.

Neither text quotes the content of the file, so a value that you pasted there by mistake is never
shown.

### Compaction settings

The `compaction` key holds the six settings of
[ADR 0013 §5 and §18.10](../../docs/adr/0013-context-compaction.md). This example shows the
defaults:

```json
{
  "compaction": {
    "enabled": true,
    "contextWindow": 1000000,
    "thresholdPercent": 75,
    "outputReserve": 16384,
    "keptMessagesBudget": 20000,
    "toolResultPruning": true
  }
}
```

- `enabled` is a JSON boolean. The variable `CODING_AGENT_COMPACTION` overrides it, and only it. The
  variable takes `true`, `1`, `false` or `0`, with case and surrounding whitespace ignored. A blank
  value counts as unset.
- `toolResultPruning` is a JSON boolean. The variable `CODING_AGENT_COMPACTION_PRUNING` overrides
  it, and only it, with the same values and rules as `CODING_AGENT_COMPACTION`. With `true`, an
  Automatic Compaction past the Compaction Threshold first plans a Tool Result Pruning
  (`src/compaction/tool-result-pruning.ts`). It shortens old failed Tool Results of more than 1,000
  characters, then old successful ones of more than 4,000, oldest first, and stops at the Pruning
  Goal, 80% of the Compaction Threshold. When it reaches the goal, no summary request is sent.
  Otherwise the summary compaction runs as before. Overflow Recovery and Manual Compaction never
  prune. With `false`, Coding Agent compacts as before this setting existed.
- `contextWindow`, `outputReserve` and `keptMessagesBudget` are whole numbers above zero.
  `thresholdPercent` is a whole number from 50 to 100. No rule compares two of them.
- `thresholdPercent` sets the Compaction Threshold. The threshold is `thresholdPercent` percent of
  the Context Window, rounded down, but at most the Context Window minus the Output Reserve. It is
  never below half the Context Window. For a 1,000,000-token
  window, the default of 75 gives 750,000. A value of 100 gives the Context Window minus the Output
  Reserve, the threshold before this setting existed.
- `contextWindow` is the Context Window of a model that declares none. No bundled model declares a
  Context Window yet, but `models.json` can declare one for a model. A model that declares its own
  Context Window uses that value, and this setting does not change it.
- All six keys work only in the Global Settings File. Each setting takes a valid value of the
  variable first, then a valid value of the file, then the default. A `compaction` value that is not
  an object makes each of the six keys invalid. Coding Agent ignores a key that it does not know.
- `src/compaction/settings.ts` describes them to the Settings Manager. The Agent Run factory reads
  them when an Agent Run opens and when a Manual Compaction starts, so a change never reaches work
  that is already running. `src/compaction/context-window.ts` (`contextWindowFor`) is the
  only place that turns a model into a Context Window. It returns the model's `contextWindow` when
  it is a whole number above zero, and the `contextWindow` setting otherwise.
- In a Session, each Agent Run compacts before a Model Turn when the Context Tokens pass the
  Compaction Threshold, and in Overflow Recovery. `compactorFor` in `src/agent-run-factory.ts`
  composes the `TranscriptCompactor` of each Agent Run (`src/compaction/compactor.ts`), and
  `runCompaction` (`src/compaction/run-compaction.ts`) runs each compaction. After two compactions
  before consecutive Model Turns, the thrash guard stops the threshold for the rest of the Agent Run,
  and the Session view shows "Automatic compaction stopped for the rest of this Coding Task: two
  compactions in a row did not free enough of the Context Window." once. With `enabled` false, no
  Agent Run compacts.
- `coding-agent run` compacts the same way under both Evaluation Profiles: `openRun` composes the
  port with an empty carried Transcript and no previous compaction. It prints no line for each
  compaction, and the thrash guard prints the same text once on standard error. `costUsd` adds the
  usage of every compaction (`collectRunCost` in `src/turn-cost.ts`), and `run.json` records the
  bound values (see [Files written](#files-written)).
- The Session Controller's `session.compact { focus? }` runs a Manual Compaction while no Agent Run
  is active, whatever `enabled` says, and the thrash guard does not count it.
  `createManualCompaction` (`src/compaction/manual-compaction.ts`) refuses with
  `nothing_to_compact` before any model call, then runs `runCompaction` on the model of the
  Session's last Model Turn. The controller checks the result with `applyCompaction` and writes one
  `compaction` record whatever the outcome. `/compact` does not call the Action yet.
- Both Evaluation Profiles read the same file and variable. `--profile terminalbench` changes only
  the Run Limits. A TerminalBench container has no Global Settings File, so an evaluation uses the defaults
  unless the job passes the variable.

An invalid value is a problem of its own:

- On the interactive path, the value falls back to the next tier, and the Session view shows one
  notice for each problem, for example "Ignored compaction.outputReserve in settings.json: it must
  be a whole number above zero. Using 16,384." or "Ignored CODING_AGENT_COMPACTION: it must be true,
  1, false or 0."
- `coding-agent run` exits 2 before any Agent Run opens. One line on standard error names the key or
  the variable and its rule, for example `coding-agent: invalid configuration:
  compaction.outputReserve in /home/ana/.coding-agent/settings.json must be a whole number above
  zero`.

Neither text quotes the value.

### Transport retry settings

The `retry` key of the Global Settings File bounds how often a model request is sent again before
its response stream opens. This example shows the defaults:

```json
{
  "retry": {
    "enabled": true,
    "maxRetries": 2
  }
}
```

- `maxRetries` is a whole number from 0 to 10. With `enabled` false the bound is 0.
- Every Agent Run, Manual Compaction and naming request uses the bound in force when it starts. A
  Cache Warming refresh is always sent once.
- `coding-agent run` reads both keys, and `transportRetryBound` in `run.json` records the bound.

## Keybindings File

The Keybindings File is your own file of Full-screen TUI keys: `~/.coding-agent/keybindings.json`,
or `keybindings.json` in `CODING_AGENT_HOME` when that variable is set. Like the Global Settings
File it is read from there only, never from a repository or the working directory, and only on the
interactive path: at startup and again on each `/reload`. `src/keybindings-file.ts` reads and shapes
it; the Full-screen TUI builds its Key table from the result and reads no file itself.

`/reload` applies a changed file at once: the keys and the hints change without a restart, and what
does not apply is reported again, even if an earlier warning said the same. A file that is no longer
valid JSON puts every action back on its default keys. A `/reload` that fails, as when the
Project Instructions cannot be read, leaves the keys as they were.

`/hotkeys` shows the keys in effect by context, then the Extension Shortcuts, each with the action id
to use in this file. An unbound action is not listed, and neither is the default `Ctrl+Shift+P`, which
many terminals send as `Ctrl+P`. The list is the Full-screen TUI's own: it is
never saved in the Session file or sent to the model, it goes away when you switch Sessions, and it
keeps the keys it showed, so run `/hotkeys` again after a `/reload`.

The file holds one flat JSON object from an action id to a key or a list of keys:

```json
{
  "session.new": "alt+n",
  "prompt.followUp": ["ctrl+shift+f", "alt+f"],
  "picker.open": [],
  "ext.git.status": "ctrl+g"
}
```

- A key or a list **replaces** that action's default keys, it does not add to them. `[]` unbinds
  the action, and the hints leave it out. An entry none of whose keys can be used is ignored, and
  the action keeps its defaults. The defaults are the standard set, or the Windows set on
  Windows and under WSL.
- The action ids are the ones of the key table: `prompt.submit`, `prompt.followUp`,
  `prompt.newLine`, `queue.select`, `queue.dequeue`, `session.new`, `picker.open`, `model.open`,
  `model.openScoped`, `model.cycleForward`, `model.cycleBackward`, `model.select`,
  `model.toggleAll`, `thinking.open`, `thinking.step`, `thinking.set`, `run.cancel`,
  `details.toggle`, `thinking.toggle`, `queue.sendNow`, `queue.edit`, `queue.delete`,
  `queue.editEnd`, `session.resume` and `mode.leave`. `prompt.newLine` applies to the Prompt and to
  an edit of a queued item.
  In the queue selection mode, an edit, the Session picker, the Model selector, Thinking Level mode
  and the Scoped Models list, keys shared by `mode.leave` and `run.cancel` leave the mode.
- `ext.<extension>.<name>` rebinds the Extension Shortcut of that command, or unbinds it with `[]`.
  A built-in binding always wins over an Extension Shortcut, and an earlier Extension wins over a
  later one. To give a built-in's key to an Extension, rebind or unbind the built-in first.

A key is zero to three modifiers (`ctrl`, `shift`, `alt`), joined with `+` in any order and each at
most once, then one key: a single printable character, or `enter` (`return`), `escape` (`esc`),
`tab`, `space`, `backspace`, `delete`, `home`, `end`, `pageUp`, `pageDown`, `up`, `down`, `left` or
`right`. Write the `+` key as `plus`. Case does not matter. These are the keys Ink 7.1.1 reports
reliably. `super`, `f1` to `f12`, `insert` and `clear` are refused. Coding Agent does not read the
terminal beyond Ink, so `shift` with `ctrl` or with a symbol reaches it only from a terminal that
answers the kitty keyboard protocol, as `shift+enter` does. The same holds for `ctrl+h`, `ctrl+i`
and `ctrl+m`: a terminal without the protocol sends them as Backspace, Tab and Enter, and the
binding never fires there. `alt+escape` is told apart from `escape` only where Ink reports the
difference; a bare `escape` also takes the Esc that a legacy terminal sends as Esc with `alt`, unless
an action is bound to `alt+escape`.

Some keys stay with the TUI: the Prompt and an edit keep every printable character without `Ctrl`
or `Alt` (so `space` too) and the plain `up`, `down`, `left`, `right`, `backspace`, `delete`,
`home` and `end`. The queue selection mode, the Session picker, the Model selector and Thinking
Level mode keep the plain `up` and `down`.
`pageUp` and `pageDown` scroll the Session view in every context. The Approval overlay, an
Extension Dialog and Slash-command autocomplete read fixed keys outside the table.

Within one context a key belongs to one action. A key you give an action wins over another
action's default key, which then loses that key. Two actions of yours on one key resolve in the
order of the key table, so the same file always gives the same keys.

A problem never stops the start, and each one is a warning in the Session view that names the file,
an action or a key, and never a value you wrote:

- A file that is not valid JSON, is not a JSON object, is larger than 256 KiB or cannot be read is
  ignored as a whole, and every action keeps its default keys.
- An entry that is neither a key nor a list of keys, an action that does not exist, a key that is
  not valid or not supported, and a key that the TUI keeps are each ignored, and the rest of the
  file still applies. The warning names an action only when it looks like an action id, so text you
  pasted in its place is never shown.
- A key that two actions share in one context is reported with the action that kept it.

## Extensions

An Extension is a TypeScript or JavaScript module that Coding Agent loads into its own process to
add or wrap tools, intercept input and Tool Calls, observe Agent Runs and show UI.
[ADR 0011](../../docs/adr/0011-extensions-api.md) is the design, and `src/extensions/public.ts` is
the public API, imported as `@coding-agent/coding-agent/extensions`.

**An Extension is not sandboxed.** It runs with your user's rights, so load only code that you
trust. Provider credentials are removed from `process.env` before any Extension loads, which is
defense in depth and not isolation.

### Writing an Extension

A module default-exports a factory `(api) => void | Promise<void>`, or an object
`{ id?, replaces?, setup(api) }`. `defineExtension` wraps either one for type checking.

```ts
import { defineExtension, Type } from "@coding-agent/coding-agent/extensions";

export default defineExtension((api) => {
  api.registerTool({
    name: "word_count",
    description: "Count the words in a piece of text.",
    parameters: Type.Object({ text: Type.String() }),
    mutation: "read_only",
    async execute(prepared) {
      const words = prepared.input.text.split(/\s+/).filter(Boolean).length;
      return { isError: false, content: `${words} words` };
    },
  });

  api.on("tool_call", (event) => {
    if (event.toolName === "bash" && String(event.input.command).includes("git push")) {
      return { block: true, reason: "Pushing is left to the person." };
    }
  });
});
```

Load it with `coding-agent --extension ./repo-guard.ts`. The string match above only shows the hook,
and a command can easily get around it. The module can import `@coding-agent/coding-agent/extensions`,
which also re-exports TypeBox's `Type`. Any other package must be installed where the Extension can
resolve it, because Coding Agent never installs one.

### Where Extensions come from

| Source | Location | Interactive | `coding-agent run` |
| --- | --- | --- | --- |
| user-global | `<CODING_AGENT_HOME>/extensions/` | loaded | not loaded |
| repository | `<repoRoot>/.coding-agent/extensions/` | only in a trusted repository, or with `--trust-repo-extensions` | not loaded |
| command line | `--extension <path>`, repeatable | loaded | loaded, except under `--profile terminalbench`, which refuses the flag |

They load in that order, each folder alphabetically and the flags in the order given. A file
reached twice loads once. `--no-extensions` turns off the two folders and keeps `--extension`.

A folder is scanned one level deep. It takes files ending in `.ts`, `.js`, `.mts`, `.mjs` or `.cjs`,
and subfolders. A subfolder loads the entries that its `package.json` lists in
`codingAgent.extensions`, or else its `index.ts` or `index.js`. The listed entries must stay inside
the subfolder, and a repository Extension must stay inside the Repository Root.

[`coding-agent models`](#listing-models) loads the same Extensions as `coding-agent run`.

An error in a `--extension` path exits 2. An error in a discovered Extension drops that Extension
only, with a Session notice.

### What the API offers

| Call | Effect |
| --- | --- |
| `registerTool` | adds a tool, or overrides a built-in one by name. `mutation` is required, and a `mutating` built-in cannot become `read_only` |
| `wrapTool` | wraps a registered tool, keeping its internals |
| `unregisterTool` | removes a tool of this Extension |
| `registerProvider` | registers or replaces this Extension's declarative physical Model Provider through an existing adapter |
| `unregisterProvider` | removes a physical Model Provider registered by this Extension |
| `registerVirtualModels` | registers or replaces this Extension's [Virtual Models](#virtual-models) under one provider id |
| `unregisterVirtualModels` | removes a group of Virtual Models registered by this Extension |
| `on("tool_call")` | runs before the Approval, and `{ block: true, reason }` refuses the call. A handler that throws blocks it too |
| `on("input")` | every mode except `coding-agent run`: passes on, rewrites or consumes what the person submits |
| `on("session_start")`, `on("session_shutdown")` | follow the Session's life |
| `on("run_event")` | observes each Run Event, without the Agent Run waiting |
| `registerSystemPromptSection` | adds a section to the Session's [system prompt](#system-prompt) |
| `registerShortcut` | binds a key at the Prompt |
| `appendEntry` | saves state in the [Session file](#session-files), which `ctx.session.getEntries` reads back |
| `getSettings` | gives a frozen copy of the checked [Effective Settings](#settings-files), never a key that Coding Agent does not know |

A `mutating` Extension Tool waits for an Approval under `ask`, like `write`. Its output is cut at
40 KiB. Extension Tools reach repository files safely only if they resolve paths through
`ctx.workspace`; nothing forces them to. Of two Extensions that register one tool name, the first
loaded wins. A tool registered after loading takes effect from the next Agent Run.

Apart from `tool_call`, a handler that throws or runs out of time gets a Session notice and Coding
Agent goes on without its result. Loading and `session_start` have 10 s. `session_shutdown`,
`input` and each system prompt section have 5 s. `tool_call` is bounded by the Run Limits.

### Virtual Models

A Virtual Model is selected like any other model, for example with `--model router/auto`,
`/model router/auto` or `defaultModel`. For each Coding Task its `route` function picks the
physical model, before the Agent Run opens ([ADR 0011 §7.2](../../docs/adr/0011-extensions-api.md)):

```ts
import { defineExtension } from "@coding-agent/coding-agent/extensions";

const small = { provider: "google", id: "gemini-2.5-flash-lite" };
const large = { provider: "google", id: "gemini-2.5-flash" };

export default defineExtension((api) => {
  api.registerVirtualModels({
    provider: "router",
    models: [
      {
        id: "auto",
        async route({ prompt, callModel }) {
          const answer = await callModel({
            model: small,
            systemPrompt: "Answer only HARD or EASY.",
            prompt,
          });
          const text = answer.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
          return text.includes("HARD") ? large : small;
        },
      },
    ],
  });
});
```

- `models` lists the physical Available Models with their Credential Status. `route` must return one
  of them. Otherwise, or when it throws, the Coding Task does not start and the prompt comes back.
- `state` is any JSON the last accepted `route` returned in this Session, or `null`. Resume restores
  it. Leave `state` out of the result to keep it.
- `callModel` sends one prompt without tools. Await every call before `route` returns. Its tokens and
  cost count in Session Usage. A model call made any other way, such as with `fetch`, is not counted.
- Routing has no time limit. Pass `signal` on to slow work. `Esc` or `Ctrl+C` cancels it, and so does
  a new or resumed Session: the Coding Task then does not start, even if `route` still returns a model.
- `/reload` is refused while `route` runs. Cancel it first.
- `coding-agent run` prints `coding-agent: routing usage: …` for the routing calls. `costUsd` covers
  them, while the `usage:` line covers the Agent Run only. When no model is picked, it exits 2 and
  writes no files.

The Model selector and `coding-agent models` do not list Virtual Models yet.

### UI

Hooks and tools get a `ctx.ui`:

- `select`, `confirm`, `input` and `editor` open a dialog over the Session view, one at a time with
  the Approvals. Call them from `tool_call`, from a tool's `execute` or from a shortcut; elsewhere
  they answer at once with nothing. `Esc` closes a dialog, and `confirm` then gives `false`.
- `notify` shows a Session notice.
- `setWorkingMessage(text)` supplies a single-line label in the Frame's running indicator. The
  latest write wins. Pass `undefined` to clear it, or let Agent Run completion or Extension Reload
  clear it automatically.
- `setStatus` puts a short text in the Extension Status row above the Session Usage Footer row.
- `setWidget` keeps a block of up to 10 lines above the Prompt.

A tool can also draw its own call and result with `renderCall` and `renderResult`. UI is plain data,
lines of text spans with a tone, and never an Ink or React component.

A shortcut works at the Prompt only. A built-in key wins over it, as does an earlier shortcut. A key
that would type a character without `Ctrl` or `Alt`, and an unmodified `Up` or `Down`, are refused.
A refused key shows a notice.

`ctx.isProjectTrusted()` is `true` only when the Repository Root is trusted: a saved or
session-only trust, `--trust-project`, or `defaultProjectTrust: "always"`. A `--trust-repo-*` flag
alone leaves it `false`, and so does `coding-agent run`. A handle from before a reload throws.

In `coding-agent run`, `ctx.hasUI` is `false`: dialogs answer at once with nothing, so a guard that
asks `confirm` blocks, `notify` goes to standard error, and working messages, statuses, widgets,
shortcuts, and renderers do nothing.

`ctx.hasUI` says only whether the Client can answer dialogs. It is always `true` in the Full-screen
TUI and always `false` in One-shot mode (`coding-agent -p`), and under `coding-agent rpc` the program
says it in `initialize`. When the Client cannot answer, each dialog gets its no-answer value at once, and `input` hooks
and Extension Commands still run. Only `coding-agent run` never runs them.

### Extension state and reload

`appendEntry(customType, data)` writes JSON that only the same Extension reads back. It is never
shown or sent to the model, and one line is at most 64 KiB. The Extension rebuilds its state from
`ctx.session.getEntries` in `session_start`. The owner is the Extension's id: the one it declares,
else its `package.json` name, else its file or folder name. `coding-agent run` writes no Session
file, so there the entries last for the run only.

The Session Controller has an `extensions.reload` Action that loads the Extensions again between
Agent Runs. `/reload` runs it. It first reads the [Settings Files](#settings-files) again, and after
the Extensions it reads the Prompt Templates and the [Keybindings File](#keybindings-file) again.

`api.getSettings()` works in `setup()` and in every hook, tool, command and shortcut. Each call
gives a new copy, and a change to the copy throws in strict mode and changes nothing else. A handle
from before a reload, or from a `setup()` that failed, throws. Extensions cannot change a Settings
File. In `coding-agent run`, the copy has the checked `compaction` and `retry` values,
`cacheWarming: "off"`, and the defaults of every other key, whatever the Global Settings File
says.

## MCP Servers

The Full-screen TUI, One-shot mode (`coding-agent -p`) and `coding-agent rpc` connect to Model
Context Protocol servers and offer their
tools to the model ([ADR 0021](../../docs/adr/0021-mcp.md)). The Built-in Extension `builtin:mcp` in
`src/mcp/extension.ts` does this. `coding-agent run` never reads an MCP Configuration File.

Servers are declared under `mcpServers` in `<CODING_AGENT_HOME>/mcp.json`, and in
`<repoRoot>/.coding-agent/mcp.json` once [Project Trust](#running-interactively) allows it:

```json
{
  "mcpServers": {
    "docs": { "command": "docs-mcp", "args": ["--stdio"], "env": { "DOCS_KEY": "${DOCS_KEY}" } },
    "tracker": { "url": "https://mcp.example.com/mcp" }
  }
}
```

A `command` starts a stdio server, and a `url` names a Streamable HTTP one. `env` and `headers`
values in the files expand `${VAR}` from the shell. An entry can also set `enabled`, `timeout` and
`connectTimeout` in seconds. A repository entry can override fields of a global one. A change to
either file applies at the next `/reload`.

A Client opening a Session over RPC (`initialize`) or through the SDK (`startSession`) can also pass
`mcpServers` in the same shape ([ADR 0025](../../docs/adr/0025-rpc-mode.md) §8). Their values are
literal (no `${VAR}` expansion), replace any matching file entry whole, start without Project Trust
(while the repository file stays behind Project Trust), stay across `/reload`, and are never saved.
`/mcp enable` and `/mcp disable` refuse on them. Under `--no-mcp`, or when a User Extension replaces
`builtin:mcp`, they are ignored with one notice. Values of `env` and `headers` are never saved,
logged, or placed on a command line, and non-harmless header values and secret-looking `env` values
of 8 characters or more are redacted.

Servers connect in the background, so a slow one does not hold up the Prompt. The TUI is the only
Client that does not wait for them: in every other Client of `openSession`
([ADR 0025](../../docs/adr/0025-rpc-mode.md) §8), an Agent Run starts only once each server has
connected or failed, at most after the server's `connectTimeout`, also after `/reload`. After 3 s a
notice names the servers it waits for. A tool is named
`mcp__<server>__<tool>`, waits for an Approval like `write`, and is offered from the next Agent Run.
`list_mcp_resources`, `list_mcp_resource_templates` and `read_mcp_resource` exist while a connected
server has resources. `/new` and `/resume` keep the connections, and `/reload` opens them again.

The Extension Status row shows `MCP: <connected>/<enabled>`, with the number of servers that failed
(`err`) or wait for a sign-in (`auth`).

| Command | Effect |
| --- | --- |
| `/mcp`, `/mcp list` | picks a server, then an action |
| `/mcp status [server]` | shows its state, tools, last error and the log file |
| `/mcp reconnect [server]` | connects again |
| `/mcp enable\|disable [server] [--repo \| --global]` | saves `enabled` in an MCP Configuration File and applies it at once (refuses on Client servers) |
| `/mcp login [server]` | signs in with OAuth in the browser. If the browser cannot return, paste the URL it ended on |
| `/mcp logout [server]` | deletes the saved sign-in and disconnects |

All of them work during an Agent Run. OAuth tokens are kept in the MCP Auth Store,
`<CODING_AGENT_HOME>/mcp-auth.json`, and the log in `<CODING_AGENT_HOME>/logs/mcp.log`.

`--no-mcp` turns `builtin:mcp` off for one process. A User Extension that declares
`replaces: ["builtin:mcp"]` takes its place.

## Listing Sessions

`coding-agent sessions` prints the Sessions of a Repository Root, newest first, on standard output
and exits 0 ([ADR 0009](../../docs/adr/0009-multi-prompt-sessions-and-session-resume.md) §9.6).
`printSessions` in `src/sessions-command.ts` implements it.

```text
coding-agent sessions [--repo-root <dir>] [--json]
```

| Option | | |
| --- | --- | --- |
| `--repo-root <dir>` | optional | the Repository Root; defaults to the working directory |
| `--json` | optional | print JSON instead of a table |

```text
Sessions in ~/shop
ID        ACTIVE  TASKS  MODEL                        STATUS                     NAME
1a2b3c4d  2h ago  3      anthropic/claude-sonnet-5-5                             fix login redirect
9f8e7d6c  1d ago  1      google/gemini-3-pro          open elsewhere (PID 4242)  add retry to fetch
5a6b7c8d  3d ago  -      openai/gpt-5                 damaged                    refactor auth
0c1d2e3f  5d ago  -      -                            newer                      -
```

- ID is the first 8 characters of the Session id, or more when another Session of the root starts
  with the same 8, so it is always enough for `--session`. ACTIVE is the time since
  the Session's last line. TASKS counts the Coding Tasks, and MODEL is the model of the last Model
  Turn.
- STATUS is `interrupted` when a crash cut off an Agent Run, which reopening the Session closes,
  `open elsewhere (PID 4242)` while another Coding Agent holds it (`(PID 4242 on build-01)` for
  another host, and no PID when the lock names no owner this build can read), `damaged` or `newer`.
  It is empty for any other Session.
- A damaged Session shows the name and model read before its malformed line, with no task count,
  though ACTIVE counts from its last well-formed line. A newer one shows only its id and the time
  its file last changed.
- On a terminal, each name is cut to the terminal's width, but keeps at least 20 columns, so on a
  narrow terminal the line wraps. A pipe gets whole names. Control characters, bidirectional
  controls included, are left out of the name.
- A root with no Session prints `No Sessions in ~/shop`.

`--json` prints the same list as one document, with full ids, `lastActivity` in epoch milliseconds
and each status as an object: `free`, `interrupted`, `damaged`, `newer`, or `openElsewhere` with the
`pid` when the lock names one, and the `hostname` for another host. A root with no Session gives
`"sessions": []`.

```json
{
  "schemaVersion": 1,
  "root": "/home/ana/shop",
  "sessions": [
    {
      "id": "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f",
      "name": "add retry to fetch",
      "lastActivity": 1796385600000,
      "codingTasks": 1,
      "model": {
        "provider": "google",
        "id": "gemini-3-pro"
      },
      "status": {
        "kind": "openElsewhere",
        "pid": 4242
      }
    }
  ]
}
```

The command only reads. It judges each Session lock as `--continue` does, but never takes or deletes
one, so a stale lock leaves its Session free to open. It never reads or writes the Repository Root
itself, so the root need not be writable. Without `--worktree`, it starts no child and skips the
[process hardening](#process-hardening), as `--version` does. A provider credential set in the environment is printed as
`[redacted]`, as on the interactive path. It exits 2 on a usage error, on a `--repo-root` that is no
directory, and on a sessions folder it cannot read (`The Sessions of ~/shop cannot be read:
<error>`), and 70 on an internal error.

`coding-agent sessions --worktree <name>` lists the Sessions of that Worktree of the repository that
holds the Repository Root, under the root that `--worktree <name>` gives (ADR 0009 §9.6). It neither
creates nor recreates the Worktree. It exits 2 with "No worktree fix-login" when the Worktree's
folder is gone, even if its branch is kept, and with "--worktree needs a git repository" outside
one. To find the Worktree folder it runs git, so this form goes through the
[process hardening](#process-hardening) first and starts git as the interactive path does.

## Writing a Bug Report after a crash

```sh
coding-agent bug-report [--output <file>] [--session <id>] [--repo-root <dir>]
```

This offline command reads local files without starting Extensions, running Key Commands,
or locking a Session. It reads Repository Settings only for a trusted root. Pass `--session`
to include counts for a saved Session under that root. A damaged Session is marked unavailable.
For live diagnostics, use [`/bug-report`](#collecting-diagnostics) in the TUI.

Both commands default to `coding-agent-bug-report-<timestamp>.md` in the working directory.
A supplied path must end in `.md`. Missing parent directories are created. Existing files
are never overwritten. The CLI prints the absolute path and exits with 0 on success, 1 on
write failure, or 2 for invalid arguments, a missing Session or an existing output file.

## Exporting a saved Session

`coding-agent export` writes a saved Session as the page that [`/export`](#exporting-a-session)
writes, without opening the TUI ([ADR 0019](../../docs/adr/0019-session-export.md) §4.2).
`runExport` in `src/export-command.ts` implements it.

```text
coding-agent export <session-id> [--output <file>] [--repo-root <dir>] [--worktree <name>]
```

| Option | | |
| --- | --- | --- |
| `<session-id>` | required | the Session's id, or the start of it that [`coding-agent sessions`](#listing-sessions) shows |
| `--output <file>` | optional | the page, which must end in `.html` or `.htm`; defaults to `coding-agent-session-<id>.html` in the working directory |
| `--repo-root <dir>` | optional | the Repository Root; defaults to the working directory |
| `--worktree <name>` | optional | export a Session of that Worktree of the repository |

It prints the absolute path of the page on standard output.

| Result | Exit code |
| --- | --- |
| The page is written | 0 |
| The page cannot be written | 1 |
| A usage error, an `--output` that is no `.html` or `.htm` file, or a Session that is not found or is refused | 2 |
| An internal error | 70 |

- Only the Sessions of the Repository Root, or of the Worktree, are searched. An id that starts
  more than one of them exits 2 with the candidates.
- It takes no Session lock, so it also exports a Session that another Coding Agent has open, as far
  as that Session is saved. A Coding Task that is starting there appears as one that did not start.
- A `damaged` or `newer` Session is refused, as when it is resumed.
- No Extension is loaded, so Extension Tool Results show their text, and the page says so.
- It reads no Settings File, Models File, Credentials File or Trust Store and makes no network
  request. A provider credential set in the environment is replaced with `[redacted]`.
- Like `coding-agent sessions`, it goes through the [process hardening](#process-hardening) only
  with `--worktree`, which runs git.

## Listing models

`coding-agent models` prints the models that Coding Agent can use now, without a network request
([ADR 0009](../../docs/adr/0009-multi-prompt-sessions-and-session-resume.md) §9.5). `printModels` in
`src/models-command.ts` implements it.

```text
coding-agent models [--provider <id>] [--search <text>] [--all] [--json]
                    [--repo-root <dir>] [--extension <path>]... [--no-extensions]
```

| Option | | |
| --- | --- | --- |
| `--provider <id>` | optional | only this provider, matched exactly |
| `--search <text>` | optional | only models whose `<provider>/<model-id>` or name contains the text, ignoring case |
| `--all` | optional | also list the models that cannot be used now |
| `--json` | optional | print JSON instead of a table |
| `--repo-root <dir>` | optional | the Repository Root that Extensions see; defaults to the working directory |
| `--extension <path>` | repeatable | load this Extension first |
| `--no-extensions` | optional | accepted, and changes nothing |

```text
MODEL                          NAME               STATUS
local/llama-3                  Llama 3            no key needed
opencode/deepseek-v4.1-flash   DeepSeek V4 Flash  OPENCODE_API_KEY
```

- MODEL is the text to pass to `--model`. The list is sorted by provider and then model id.
- STATUS says where the provider's credential comes from, or with `--all` why the model cannot be
  used, such as `no credential: set XAI_API_KEY`. `blocked (configuration)` means that an ignored
  `models.json` set the provider's credential or endpoint. A listed model can still fail: the
  command never checks a credential with the provider and never runs a Key Command.
- With no model to list, standard output is empty and standard error says what to try.
- Only the Extensions named by `--extension` load, as in `coding-agent run`, and the models of the
  providers that they register are listed. Interactive mode also loads the ones it discovers, so
  name those here to load them.

`--json` prints one document. `null` means that the value is unknown, while a rate of `0` is known
to be free. Rates are in USD for one million tokens.

```json
{
  "schemaVersion": 1,
  "models": [
    {
      "kind": "physical",
      "provider": "local",
      "id": "llama-3",
      "reference": "local/llama-3",
      "name": "Llama 3",
      "available": true,
      "statusLabel": "no key needed",
      "credentialStatus": {
        "state": "keyless",
        "source": "none",
        "note": null,
        "failure": null
      },
      "configuration": {
        "usable": true,
        "blockingProblemIds": []
      },
      "contextWindow": 128000,
      "maxOutputTokens": null,
      "thinkingLevels": [],
      "cost": null
    }
  ],
  "problems": []
}
```

`problems` holds every current problem, whatever the filters. A warning, such as one about a
provider that two Extensions register, does not change the exit code. What an Extension prints with
`console` goes to standard error. The command exits 0 when it lists models, when there is none to
list, and when only the Credentials File has a problem. An invalid `models.json`, an Extension that
fails to load, or, with `--extension`, a Global Settings File that `coding-agent run` would refuse
exits 2 after printing what is left. A usage error, an unknown provider and a `--repo-root` that is
no directory exit 2 and print nothing on standard output. An internal error exits 70.

## Version

`coding-agent --version` prints `coding-agent <version> <commit>` on standard output and exits 0.
The version comes from `package.json`. The commit is the one that the artifact build defines. A
run from source has no commit and prints `coding-agent <version> (no commit)`. The Harbor adapter
compares this line with `artifact-manifest.json` before each trial
([ADR 0005 §6](../../docs/adr/0005-terminalbench-evaluation-protocol.md)). `--version` must be the
only argument. After `run`, it is an unknown flag.

`bun run build:executable` builds `dist/coding-agent` for the machine it runs on, or
`dist\coding-agent.exe` on Windows. It has no commit either. `bun run build:artifact` builds the
evaluation executables and their manifest. The procedure is in
[Evaluation artifact build](../../scripts/README.md#evaluation-artifact-build).

### Cancelling a run

Once `src/cli.ts` listens for them, `SIGINT` and `SIGTERM` cancel the run and do not end the
process. `src/cli.ts` turns either one into an abort of the `signal` it gives `runHeadless`, and
`runHeadless` dispatches the `cancel` command, the only cancellation path of
[ADR 0004 §3](../../docs/adr/0004-package-apis-and-dependency-direction.md). The signal's name
becomes the cancellation reason in the Agent Result.

- A run whose active work quiesces within the Cancellation Grace Period settles `cancelled` and
  exits 130, with the three files written. The Agent Result reports `workspaceChanged` and
  `partialChangesPossible`.
- A signal that arrives before the Coding Task starts cancels the Agent Run in place of
  starting it. The run makes no Model Turn and still exits 130 with the three files.
- A signal while a [Virtual Model](#virtual-models) is picking the model exits 130 and writes no
  files, because no Agent Run opened.
- A run whose active work ignores the cancellation past the grace period settles `failed` with
  `CANCELLATION_TIMEOUT` and exits 1, with the three files written.
- Only the first signal cancels. A later one changes nothing while the Agent Run is cancelling
  or writing `result.json`.
- `src/cli.ts` listens for the signals from just before the ancestor check until `runHeadless`
  returns. A signal before the Agent Run opens cancels it as soon as it opens; a second one
  before then ends the process by that signal, so a run stuck in configuration can still be
  stopped. A signal outside that window ends the process in the default way.

Work that outlived the Agent Result, such as a Model Turn that ignored the cancellation, would
hold the process open. So on every path `src/cli.ts` waits until what it printed has been written
and then calls `process.exit`.

On Windows, sending a signal to another process ends it at once and runs no handler. The tests
that send a signal to the executable are therefore skipped there, and Ctrl+C in a Windows console
is untested. The in-process tests of `runHeadless` cover the exit 130 path and
`CANCELLATION_TIMEOUT` on every platform.

### Files written

A run writes three files into `--output-dir`
([ADR 0005 §4](../../docs/adr/0005-terminalbench-evaluation-protocol.md)). An evaluator reads the
outcome from `result.json`, rebuilds the trajectory from `events.jsonl`, and reproduces the run
from `run.json`. It does not need standard output. `src/run-files.ts` writes all three, and each
carries `"schemaVersion": 2`.

**`run.json`** is written before the Coding Task starts. It is one JSON object with these fields:

| Field | Content |
| --- | --- |
| `codingAgent` | `version` and `commit`. The commit is `null` in a run from source. The artifact build (`bun run build:artifact`) sets it with `bun build --define CODING_AGENT_COMMIT='"<commit>"'` |
| `provider`, `model` | the resolved provider and exact model id |
| `virtualModel` | `provider` and `id` of the selected [Virtual Model](#virtual-models), present only when one picked `model` |
| `thinkingLevel` | the requested Thinking Level, or `null` for the provider default |
| `sampling` | `maxOutputTokens` and `temperature`. `null` means the provider's default |
| `transportRetryBound` | how often `@coding-agent/ai` re-issues a request before its stream opens |
| `repoRoot` | the canonical Repository Root |
| `profile`, `limits` | the Evaluation Profile and its resolved Run Limits |
| `approvalPolicy` | the Approval Policy |
| `verification` | `command`, or `null` when no command is configured |
| `tools` | the name of each registered tool |
| `systemPrompt` | the assembled system prompt |
| `compaction` | `enabled`, `contextWindow`, `thresholdPercent`, `outputReserve`, `keptMessagesBudget` and `toolResultPruning`: the values bound into the run's compaction, also when `enabled` is false. `contextWindow` is the Context Window of the run's model, and the output cap stays in `sampling` |

**`events.jsonl`** holds one Run Event on each line, in the envelope of
[ADR 0002](../../docs/adr/0002-agent-session-state-machine-and-event-protocol.md) with
`schemaVersion` added. The run appends each line when the event arrives. It leaves out
`assistant_content_delta`, `tool_execution_progress` and `verification_progress`, because the
completion events carry the final message, the Tool Result and the evidence. The other events keep
their `sequence`, so a gap in the numbers marks the events that were left out.

Every `tool_call_completed` carries a Tool Result. A call that was skipped, or stopped while running
without returning a result, carries a Closing Tool Result with `isError: true`. `run_started`
carries `carriedMessages`, which is always 0 in a headless run. A headless run takes no Steer, so
its log holds no `steer_taken`. The `run_settled` of a run that started and did not succeed carries
its Outcome Note as `outcomeNote`, and any `run_settled` carries `wordingFailure` when Coding Agent
could not word a Closing Tool Result or the note. `compaction_started` and `compaction_completed`
are written like the other events, and `compaction_completed` keeps its `details` whole: the notes,
the file lists, the Context Tokens before and after, and the Person Messages that the Compaction
Summary copied (`userMessages`, `currentTaskAt` and `userMessagesLeftOut`). Only a Tool Result's
`details` and `metadata.exitCode` are left out. The exit code stays in the text of the Tool Result.
Logs written before these fields and events existed have the same `schemaVersion`, so a reader
treats each of them as optional.

The Agent Run never waits for the log. A killed process can therefore lose the last events. A
log is complete only if its last line is a `run_settled` event. A reader must treat any other
log as truncated, and must not take its last event as the outcome of the run. Each line is written
when its event arrives, so a reader can also catch a line half written, during a run or after a
kill. Only a line that ends in a newline is a whole event, and a reader ignores the text after the
last newline.

**`result.json`** is written after the Agent Run settles and the log has written its last
event. It holds `exitCode`, `result` (the Agent Result) and `finishedAt` (the time the run received
the Agent Result, in ISO 8601).

A `MODEL_FAILURE` carries `details` with `phase` (`request`, `stream` or `finish`), `reason`, and
optionally `rawReason` and `httpStatus`. `httpStatus` is the provider's HTTP status when a response
failed the request; after the SDK's transport retries it is the last attempt's. ADR 0005 §7 reruns a
trial whose `httpStatus` is 401, 403, 429 or 5xx. The `openai`, `openrouter`, `xai` and `opencode`
providers record it; `anthropic` and `google` do not, so their failures are never rerun-eligible on
this condition. A Custom Provider records it when its `variant` is `chat_completions` and does not
when it is `messages`. An error that a provider sends after it answered HTTP 200 has no `httpStatus`
either, because the SDK raises it without one. Only a request refused before the stream opened
carries one.

```json
{
  "exitCode": 1,
  "result": {
    "outcome": "failed",
    "failure": {
      "code": "MODEL_FAILURE",
      "message": "the model request failed: 429 Rate limit exceeded for this window",
      "details": { "phase": "request", "reason": "error", "httpStatus": 429 }
    }
  }
}
```

These rules apply to all three files:

- The credential value is never written. Each string and each property name goes through the same
  replacement as the printed text, so the value appears as `[redacted]`.
- When the output directory holds files of an earlier run, the run removes the old `result.json`
  before it writes `run.json`, and it empties `events.jsonl`. It does this once the Agent Run
  is open. A run that is refused before that point, with exit code 2 or 70, leaves the directory as
  it was, so the files of the earlier run stay.
- `run.json` and `result.json` are each written to `<name>.partial` and renamed into place, so a
  reader finds the whole document or none. A killed run can leave a `.partial` file, which a reader
  ignores.
- When a file cannot be written, the run exits 70. A failure before the Coding Task starts ends
  the run before its first Model Turn, and the run removes the `run.json` and `events.jsonl` it
  wrote. A failure in the log during the task shows only after the Agent Run settles. The run then
  still writes `result.json`, with `exitCode` 70, and the log has no `run_settled`, so a reader
  treats it as truncated. A failure to write `result.json` leaves none. Either way the run still
  prints the final message and the outcome.

### Agent Run factory

`src/agent-run-factory.ts` is the one place that builds an Agent Run. `prepareAgentRuns` builds
what every run of a Session shares and returns the function that opens one, which the interactive
path uses. `runHeadless` calls `openRun`, which does both for its single run. The factory builds the
Workspace Resolver, the tool registry, the system prompt, the Verification Policy and the
`ModelPort`, and it supplies the clock and the identifiers:

- It registers the selected Built-in Tools (by default `read`, `grep`, `find`, `ls`, `write`,
  `edit` and `bash`, in registry order; `powershell` is opt-in on Windows) through
  `createDefaultTools`, and then applies the tools of any loaded [Extensions](#extensions).
- It builds one tool acquirer from the environment, which `grep` and `find` take their
  [Managed binaries](#managed-binaries) from. `prepareAgentRuns` returns it, so the interactive
  path can fetch them early.
- It builds the Verification Policy with `createVerificationPolicy`, from the configured command or
  `null` when none is configured (see [Verification command](#verification-command)). The policy
  runs the command through a Verification Runner bound to the Agent Run's Workspace Resolver.
- The entry point passes in the child launcher. `src/cli.ts` creates it after
  [process hardening](#process-hardening), with the credential names `@coding-agent/ai` declares, so
  every `bash` and Verification child starts without a provider credential.

When the factory opens no Agent Run, the run removes the output directory it created, as a
configuration error does.

### Named task

`tests/fixtures/named-task/` holds the named fixture task, "add a failing test, then make it pass",
and the fixture repository it runs against. Both are fixed artifacts:
[its README](tests/fixtures/named-task/README.md) says why and gives the rules for changing them.

`tests/named-task.test.ts` is the end-to-end test of
[ADR 0006](../../docs/adr/0006-implementation-order-and-mvp-completion-checklist.md) §6 item 5. It
runs the executable on a copy of the fixture repository with `bun test` as the verification command,
against the recorded responses of one live run, and needs no network and no credential. The run
fails Verification once, gets the `[Verification Failed]` feedback, and passes the second time. It
runs twice and asserts that both runs reach the same outcome and log the same events, times and
identifiers. The Verification evidence differs between runs, because `bun test` prints its own
timings and the Verification Runner measures durations with the real clock. The fixture README says [how to record the responses again](tests/fixtures/named-task/README.md#recording-the-responses-again).

To run the task against Google on a copy of the fixture repository:

```sh
cp -R packages/coding-agent/tests/fixtures/named-task/repo /tmp/named-task-repo
GOOGLE_API_KEY=... packages/coding-agent/src/cli.ts run \
  --task-file packages/coding-agent/tests/fixtures/named-task/task.md \
  --provider google --model gemini-3.5-flash-lite --approval-policy auto-approve \
  --output-dir /tmp/named-task-out --repo-root /tmp/named-task-repo
```

### Recorded provider responses in tests

The tests run the executable against recorded provider responses, and the command line of
ADR 0005 §3 has no flag for that. The injection uses Bun, not Coding Agent:

- A test starts the bin entry as `bun --preload tests/support/replay-provider.ts src/cli.ts run ...`,
  with the two Bun flags of the shebang before `--preload`. The arguments after the bin entry are
  exactly the ADR 0005 §3 command line.
- The preloaded module replaces `globalThis.fetch`, which every provider adapter sends through. It
  answers each request with the next file named in `CODING_AGENT_TEST_REPLAY_FIXTURES`, a
  comma-separated list of paths below `tests/fixtures/`.
- Nothing in `src/` knows about fixtures. The shipped executable has no test hook and no base URL
  setting. One variable can still redirect a credential: the `anthropic` provider sets no base
  URL, so its SDK sends the key to the server that `ANTHROPIC_BASE_URL` names when the variable is
  set. The other providers set their base URL and ignore such a variable. Only the process that
  starts Coding Agent sets its environment, so a Tool Call cannot redirect the key. The credential
  isolation test in `evaluation/terminalbench` uses this variable to reach its fake model server.
- The end-to-end test also preloads `tests/support/fixed-clock-and-ids.ts`. It replaces
  `src/clock-and-ids.ts`, which supplies the Agent Run's clock and identifiers, the time in
  `result.json` and a Session's creation time, with a clock that never moves and identifiers that
  count from 1. Two replays then log the same times and identifiers.
- `tests/run-recording.test.ts` compares the request bodies and `events.jsonl` of three runs with a
  committed recording. A change of either fails it until the recording is updated
  ([how](tests/fixtures/run-recording/README.md)).

A `BUN_OPTIONS` variable would remove even the Bun flag. It was rejected, because its quoting is
fragile. Bun 1.3.14 silently skips a quoted preload path that contains a space, and only a
backslash before the space loads it. A skipped preload would send the test's request to the real
provider.

## Configuring a run

`coding-agent run` takes the flags ADR 0005 §3 lists (plus repeatable `--extension <path>` and
`--skill <path>` outside `--profile terminalbench`, and `--no-extensions`, `--no-skills`, and
`--no-prompt-templates` as Headless no-ops per ADR 0011 §2.4–§2.5, ADR 0014 §4.6, and ADR 0015
§7.3), and other settings come from the environment and user-level files such as the
[Global Settings File](#settings-files) and [Credentials File](#credentials-file). No file in the
repository or the working directory can configure the agent: the executable does not autoload
`.env` or `bunfig.toml`.

On Linux and macOS the `coding-agent` bin entry does this through its shebang,
`bun --no-env-file --config=/dev/null --no-install`. On Windows, run the executable that
`bun run build:executable` writes, `dist\coding-agent.exe`. The bin entry cannot start there, because
Bun's Windows bin shim does not understand `env -S`, and Bun 1.3.14 on Windows accepts no empty device
as `--config` (`/dev/null` fails to open and `NUL` crashes Bun). A `bun src/cli.ts` run there loads a
`bunfig.toml` preload from the working directory.

Relative paths in `--task-file`, `--output-dir` and `--repo-root` resolve against the working
directory. `--model` must be listed for `--provider` in the `@coding-agent/ai` provider directory.

### Provider credential

The selected provider uses its saved Provider Login first, then its Models File credential, then
its Environment Credential. The first configured source remains authoritative when authentication
fails. The provider credential value is redacted in output and run records.

| `--provider` | Variable, first one set wins |
| --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `google` | `GOOGLE_API_KEY`, then `GEMINI_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `opencode` | `OPENCODE_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `xai` | `XAI_API_KEY` |

Surrounding whitespace is ignored, and a blank variable counts as unset, so `google` falls back to
`GEMINI_API_KEY` when `GOOGLE_API_KEY` is blank. `@coding-agent/ai` declares these names
(`PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER`), and its provider adapters read them with the same
`readEnvCredential` lookup.

`opencode` is OpenCode's Go subscription gateway (ADR 0007), not its Zen plan. Each request names
the client with a `coding-agent/<version>` user agent, and every request of one Agent Run
carries the same `x-opencode-session` header, which is what lets the gateway reuse its prompt
cache.

### Credentials File

Interactive mode and `coding-agent run --approval-policy ask` read
`<CODING_AGENT_HOME>/credentials.json` before loading User Extensions. The file holds Provider
Logins in UTF-8 JSON and is limited to 1 MiB. Symbolic links are followed to regular files. On
Linux and macOS the file must be unreadable by group and other users (use `chmod 600`).

A file error gives interactive mode one startup notice and ignores the file. Headless `ask`
exits 2 on a file error. A saved login for a disabled flow is skipped with a notice, and other
configured credential sources can still be used.

An interactive Session checks whether the file changed before each Agent Run and before it lists
models. While the file is unchanged, the check reads only its metadata. When the file changed, for
example after a sign-in or sign-out in another Session or process, the Session uses the new file
from that run on. An Agent Run that is already open keeps the credential that it opened with. After
a sign-out elsewhere, the provider falls back to its environment variable, if one is set.
`coding-agent run` reads the file once, at startup.

After repairing or replacing the file, you can also run `/reload` to use it in the current Session.
If the file still has a problem, the notice appears again. The Footer shows a red `! provider/model` when
authentication fails or the Models File blocks the provider. A missing credential alone shows no
error marker. If the selected model becomes unavailable, the selection stays in place until you
choose another with `/model`.

The Full-screen TUI signs in and out while no Agent Run is active. Outside the TUI, use
[`coding-agent auth login` and `auth logout`](#signing-in-from-a-terminal). In the TUI:

- `/login [provider]` lets you enter a literal API key for any built-in Model Provider. Enter the
  key only in the masked field. The prompt trims surrounding whitespace and requires at least
  eight characters. Press Enter to save or Esc or Ctrl+C to cancel. The Credentials
  File stores the key in plain text. Changing the kind of a Provider Login requires confirmation.
- For OpenRouter, choose **Enter API key** or **Open browser**. The browser returns to
  `127.0.0.1`. From another computer, you can paste the code or the whole redirect URL into
  the browser sign-in dialog.
- `/logout [provider]` removes a stored sign-in and deletes the file with the last one. To revoke
  a key, delete it at the provider (for [OpenRouter](https://openrouter.ai/settings/keys)).

A stored sign-in is used before the provider's environment variable, from the next Agent Run on.
Interactive mode starts without any credential, so a first sign-in needs no key from another source;
choose a model with `/model` afterwards. A file that cannot be read, or a link to a missing file, is
never overwritten: fix or delete it first.

`coding-agent run --approval-policy auto-approve` checks for the file's presence and exits 2 before
opening an Agent Run if the path exists. This applies to every provider and profile, including a
dangling symbolic link at that path.

[`coding-agent models`](#listing-models) reads the file without a lock. A file error there gives a
notice and does not change the exit code.

If a Tool Call requires Approval under headless `ask`, the CLI cancels the run, explains why on
stderr, and exits 130.

### Signing in from a terminal

Three `coding-agent auth` commands work without the TUI:

```sh
coding-agent auth login [provider]
coding-agent auth logout [provider]
coding-agent auth check [--provider <id>] [--model <ref>] [--json] [--no-refresh]
```

`auth login` and `auth logout` have the steps and the Model Providers of `/login` and `/logout`,
as plain prompts in the terminal. Without a provider, they ask for one from a numbered list. `auth
login` asks for the API key without showing what you type. For OpenRouter it also offers the
browser sign-in: it prints the URL, and you can paste the code or the whole redirect URL into the
terminal. Ctrl+C cancels a question.

- They need a terminal on standard input and output. Without one, they exit 2. A program that has
  no terminal sets the API key of the Model Provider in the environment instead.
- There is no flag for a key, so a key never appears on a command line or in the shell history.
- Signing in selects no model. Choose one with `/model` or `--model` afterwards.
- They exit 0 when the sign-in or sign-out is saved, also when a warning follows it, such as a
  Models File that blocks the provider. `auth logout` also exits 0 when the provider has no stored
  sign-in. They exit 1 when it failed, 2 for an unknown Model Provider or without a terminal, and
  130 when you cancel before anything is saved.
- Before the first question, they print on stderr the warnings that the TUI shows when it opens,
  such as a Credentials File that other users can read or a Models File that cannot be parsed.
- A Session that is open in the TUI uses the new Credentials File from its next Agent Run on.

`/login` and `/logout` work only in the TUI. Any other Client gets a refusal that names `coding-agent
auth login` or `auth logout`. When a Session has no model, the refusal of a prompt names `coding-agent
auth login` and the environment variables.

`auth check` reports whether a Model Provider, or the provider of a Model Reference, has a usable
credential, without printing it. It exits 0 (ready), 1 (not ready) or 2 (invalid). `--json` prints
one JSON object, and `--no-refresh` neither refreshes a sign-in nor runs a Key Command.

### Verification command

Set `CODING_AGENT_VERIFICATION_COMMAND` to the shell command that checks each Candidate Completion,
for example `bun test`. It runs in the repository root with no Approval, so it is the user's
choice, never the repository's:

- it is not a flag, because ADR 0005 §3 fixes the command line;
- it is not read from a file in the repository, because a repository the agent works on could then
  run a command of its own choosing;
- unset means no command is configured, and Verification is a non-gating success
  ([ADR 0003 §3](../../docs/adr/0003-mvp-context-planning-verification-and-session-memory.md));
- set but blank is a configuration error.

The command runs after each Candidate Completion, with the timeout of a `bash` Tool Call (30 s),
and its output is bounded to 40 KiB:

- exit code 0: the Agent Run succeeds;
- any other exit code: the next Model Turn gets a `[Verification Failed]` message with the command,
  the exit code and the output, and the model keeps working;
- a timeout, or a command that could not run, for example on a shell syntax error or exit code 126
  or 127: the Agent Run fails with `VERIFICATION_FAILED`.

The interactive path and the end-to-end test configure a command this way. The headless evaluation
path leaves it unset ([ADR 0005 §5](../../docs/adr/0005-terminalbench-evaluation-protocol.md)).

### Run Limits

The `default` profile uses the ADR 0003 §4 limits: 30 Model Turns, 100 Tool Calls, 600,000 ms and 3
consecutive recoverable failures, with a 5,000 ms cancellation grace. The grace is long enough for a
tool or Verification child to go from `SIGTERM` to `SIGKILL`, and short enough that a cancelled run
still writes its files inside the 10 s `docker stop` allows.

The `terminalbench` profile uses the ADR 0005 §5 limits: 250 Model Turns, 1,000 Tool Calls,
3,600,000 ms and 10 consecutive recoverable failures. Its cancellation grace is the same as in
`default`. A profile changes only these limits. The system prompt, Project Instructions discovery, the
Scratchpad convention, the tools and the model settings are the same under both profiles. The values
live in `RUN_LIMITS_BY_PROFILE` in `src/run-config.ts`, so a build fixes them, and no flag or
environment variable changes them. `run.json` records the profile name and its resolved limits.

### Model settings

The sampling settings are fixed by the build, and the transport retry bound comes from the
[`retry` settings](#transport-retry-settings). No flag changes them, and they are the same under
every profile. They are bound into the `ModelPort`, so Agent Core never reads them, and `run.json`
records them.

- **Output cap** — Coding Agent requests 32,000 tokens for an ordinary `anthropic` Model Turn
  before applying the model's known Output Limit (ADR 0004 §2). The other providers keep their
  defaults. Anthropic alone requires a cap, and without one `@coding-agent/ai` falls back to 4,096
  tokens, too few for a large `write`. One cap shared by every provider would
  break models: OpenAI reasoning models reject `max_tokens`, and some models allow fewer tokens
  than others.
- **Temperature**: the provider's default for every provider.
- **Transport retry bound**: `retry.maxRetries`, 2 by default, or 0 when `retry.enabled` is false.
  `@coding-agent/ai` re-issues a request only before its response
  stream opens ([ADR 0004 §2](../../docs/adr/0004-package-apis-and-dependency-direction.md)), so a
  transient 429 or 5xx at the start of a Model Turn does not end the run.

Agent Core always asks for parallel Tool Calls to be disabled. The `ModelPort` passes that request
to every provider except Google, whose API cannot honour it; Agent Core still accepts a batch.

### System prompt

Every Agent Run starts from one system prompt. `assembleSystemPrompt` in
`src/system-prompt.ts` builds it
([ADR 0003 §1 and §2](../../docs/adr/0003-mvp-context-planning-verification-and-session-memory.md)).
The Agent Run factory calls it and passes the prompt to `openAgentRun`. The prompt contains these
parts:

- the planning requirement, which asks for a numbered plan before the first mutating Tool Call
- the Scratchpad convention, which is the `.scratch/` directory in the repository root
- the paragraphs that explain the `<task_outcome>` and `<compaction_summary>` messages, which
  Coding Agent adds to the Transcript. Both are present in every Session.
- the name of each registered tool
- the working directory, which is the Repository Root, and the platform

Loaded [Extensions](#extensions) add their system prompt sections, and the one-line snippets and
guidelines of their tools.

The planning requirement names only the mutating tools that are registered. With `write`, `edit`
and `bash` registered, it is the sentence of ADR 0003 §2 word for word. The prompt does not repeat
tool descriptions, because each tool definition gives them to the model on every request.

If the repository has Project Instructions, the prompt also contains them. The Coding Agent looks
for `AGENTS.md` and then `CLAUDE.md` in the Repository Root. It uses the first one that it finds
and does not read the other. The prompt takes nothing else from the repository at startup. The model
uses its tools to read other files on demand.

The Path Jail is the rule that keeps tool paths inside the Repository Root and off symbolic links.
To count as found, a candidate must be a regular file that the `read` tool can open, or a link to
one:

- If the candidate is a symbolic link, the Coding Agent reads the link's target. The target goes
  through the Path Jail like any path from the model. Thus a target outside the repository, or a
  link to another link, is never read.
- If Git cannot create links, it writes each link as a plain file that holds the target path. This
  happens on Windows with `core.symlinks=false`. A candidate of one line, with no newline, that
  names another regular file counts as such a link.
- The `path` attribute in the prompt names the file that the content came from. For a link, it is
  the target.

If a candidate is missing, the Coding Agent tries the next one. If a candidate is a directory, is
empty, or is a link to nothing usable, the Coding Agent also tries the next one. It then adds the
candidate and the reason to the `skipped` list, and the run prints each entry on standard error. If
the file found cannot be read, for example because of its permissions, `assembleSystemPrompt`
returns `INVALID_CONFIGURATION`, and the Agent Run factory opens no Agent Run. The CLI exits 2 on
this error, as it does for the configuration errors below.

The packaged instructions are 32,768 UTF-8 bytes at most. A larger file is cut at a character
boundary, and the marker `[...project instructions truncated...]` follows on a line of its own. The
marker counts toward the limit. A file that starts with a UTF-16 byte order mark (the two bytes that
give the byte order) is decoded as UTF-16. Windows PowerShell 5.1 writes files this way. In any
other file, bytes that are not valid UTF-8 become U+FFFD. The instructions go into the prompt inside
these tags:

```xml
<project_context>
<project_instructions path="AGENTS.md">
...
</project_instructions>
</project_context>
```

A `<` in the content that opens or closes one of these tags becomes `&lt;`, so the content cannot
end them early. The escaped form counts toward the limit. The rest of the content stays as it is.

### Configuration errors

A [Credentials File problem](#credentials-file) can exit 2 before the Agent Run opens. The
following checks also exit 2 before opening an Agent Run, with the reason on standard error:

- a [Global Settings File](#settings-files) that is not valid JSON, is not a JSON object, or cannot
  be read;
- an invalid `CODING_AGENT_COMPACTION`, or an invalid value of a `compaction` key in the Global
  Settings File (see [Compaction settings](#compaction-settings));
- an invalid value of a `retry` key in the Global Settings File (see
  [Transport retry settings](#transport-retry-settings));
- a model the provider does not list;
- no usable credential for the provider (a blank environment value counts as none);
- a blank `CODING_AGENT_VERIFICATION_COMMAND`;
- a repository root that does not exist, is not a directory, cannot be listed, or is not writable;
- a task file that does not exist, is not a regular file, is larger than 1 MiB, cannot be read, is
  not UTF-8, or is blank;
- an output directory that cannot be created or is not writable;
- Project Instructions that are found but cannot be read (see [System prompt](#system-prompt)).

Checks run in that order and the first problem wins. The output directory is created only once every
other check has passed, and whatever it created is removed again if it then proves unusable, so a
configuration error writes nothing.

The [ancestor check](#ancestor-check) and then the
[CAP_SYS_PTRACE drop](#dropping-cap_sys_ptrace) run before all of these. When the ancestor check finds a credential in an ancestor process, or the drop
finds the capability still held, the run also exits 2 and writes nothing.

## Managed binaries

`grep` runs `rg` (ripgrep) and `find` runs `fd`. Coding Agent gets both itself, pinned to one
version each ([ADR 0010](../../docs/adr/0010-managed-binary-acquisition-for-grep-and-find.md)).

| Binary | Pinned version | Oldest version accepted from `PATH` |
| --- | --- | --- |
| `rg` | 16.0.0 | 13.0.0 |
| `fd` | 10.5.2 | 10.5.1 |

Each binary is looked for in this order:

1. **The cache**, at `<cache>/bin/<tool>/<version>/<binary>`.
2. **`PATH`** (`rg`, and `fd` or `fdfind`). The pinned version is used as it is. Another version at
   or above the oldest accepted one is used only when the pinned one cannot be downloaded.
3. **A download** of the pinned release from GitHub, checked against its recorded size and SHA-256
   digest before it is unpacked into the cache. It needs no Approval. The proxy variables
   `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` apply.

Downloads exist for Linux, macOS and Windows on x64 and arm64. On any other platform, install `rg`
and `fd` with the system package manager. `bash` Tool Calls do not get the cached binaries on their
`PATH`.

### Cache location

| Platform | Default cache root |
| --- | --- |
| Linux | `$XDG_CACHE_HOME/coding-agent` when `XDG_CACHE_HOME` is an absolute path, otherwise `~/.cache/coding-agent` |
| macOS | `~/Library/Caches/coding-agent` |
| Windows | `%LOCALAPPDATA%\coding-agent` |

When the default root cannot be created or written, a temporary directory is used for that process.
Old version directories are not removed.

### Environment variables

| Variable | Effect |
| --- | --- |
| `CODING_AGENT_CACHE_DIR` | replaces the cache root. A relative path resolves against the working directory, and a blank value counts as unset. A directory set here that cannot be used is a failure, with no temporary fallback |
| `CODING_AGENT_OFFLINE` | `1`, `true` or `yes`, in any letter case, stops downloads. The cache and `PATH` are still searched |

### First use and prefetch

The interactive path fetches `rg` and `fd` together in the background once the TUI is up. The Prompt
takes input meanwhile, and a `grep` or `find` that needs a binary still on its way waits for that
same fetch. A download that was installed, or a `PATH` binary of another version that had to be
used, is reported as a notice in the Session view. A binary that was already there is not reported. Quit and
`SIGINT` or `SIGTERM` abort the fetch and wait for it to remove its partial files before the TUI
closes.

`coding-agent run` fetches nothing in advance. The first `grep` or `find` Tool Call gets the binary,
with no progress shown while it waits.

### Failures

A binary that cannot be had does not end the run. The `grep` or `find` Tool Call fails with
`TOOL_INTERNAL_ERROR` and a message of the form `<name> <version> is not available: <cause>.
<remedy>.`, and the model can use `bash` instead. A failed prefetch adds no notice, and the next
Tool Call tries again.

### Bumping a version

The pinned versions, sizes and digests are in `packages/tools/src/managed-tools.json`. Follow
[Updating pinned versions](../../scripts/README.md#updating-pinned-versions-scriptsupdate-managed-toolsts),
then update the table above.

## Process hardening

On Linux, the Coding Agent process marks itself non-dumpable as soon as its arguments parse. This
is rule 2 of [ADR 0001 §8](../../docs/adr/0001-tool-contracts-and-safety-policy.md). Right after
argument parsing, `main` in `src/cli.ts` calls `markProcessNonDumpable` from `src/non-dumpable.ts`.
A usage error exits 2 before this step and starts no child. `--version`,
[`coding-agent sessions`](#listing-sessions) and
[`coding-agent export`](#exporting-a-saved-session) also run before it, since none starts a child.
With `--worktree <name>`, the last two start git, so they run after this step. The
step comes before configuration and the dispatch of the two entry points. Thus it precedes every
Tool Call and Verification child, on both entry points and under both Approval Policies. When they
load, the modules that `src/cli.ts` imports must not start a child, because they run before `main`.

Rule 1 of the same section removes the provider credentials from the environment of each `bash`
and Verification child. That removal blocks only the inherited copy. The credential stays in the
`/proc/<pid>/environ` and the memory of the Coding Agent process. A delete inside the process does
not rewrite the environment region that `execve` fixed. A same-user process can read those files
of a dumpable process. A non-dumpable process denies a same-user process without `CAP_SYS_PTRACE`
its `/proc/<pid>/environ`, its `/proc/<pid>/mem` and the links in its `/proc/<pid>/fd`.

The call goes through `bun:ffi` to `prctl(PR_SET_DUMPABLE, SUID_DUMP_DISABLE)` in the C library, and
then reads the flag back with `PR_GET_DUMPABLE`. If either step fails, the Coding Agent starts
nothing and exits 70. The message names the `errno` of a failed `prctl`.

The guarantee has these limits:

- A child with `CAP_SYS_PTRACE` can still read these files, for example root with the full
  capability set on a host. Under `"auto-approve"` the Coding Agent removes the capability from
  itself first, so a child starts without it (see
  [Dropping CAP_SYS_PTRACE](#dropping-cap_sys_ptrace)). Under `"ask"` the limit stays.
- A reader with `CAP_SYS_ADMIN` or `CAP_PERFMON` can still open `/proc/<pid>/environ`, but not the
  memory or the fd links. If the ptrace check fails for read access, the kernel accepts these
  capabilities instead (`perfmon_capable()` in `mm_access`). The file belongs to root once the process is
  non-dumpable. Thus such a reader must also be root or hold `CAP_DAC_OVERRIDE` or
  `CAP_DAC_READ_SEARCH`.
- Docker's default capability set has neither `CAP_SYS_ADMIN` nor `CAP_PERFMON`. Thus root in a
  default container gets `EACCES` on all three files. This was tested on Linux 6.18 under WSL2,
  with Docker's default capability set applied through `capsh`.
- A caller with DAC override (permission to bypass file modes), such as root or a holder of
  `CAP_DAC_OVERRIDE` or `CAP_DAC_READ_SEARCH`, can still list the fd numbers in `/proc/<pid>/fd`.
  It cannot follow the links.
- It protects only the Coding Agent process. An ancestor that still holds the credential stays
  readable, for example the shell that exported it. The [ancestor check](#ancestor-check) refuses
  that launch under `"auto-approve"`. It finds a credential in the environment or the arguments of
  an ancestor. It cannot see a credential that an ancestor set after it started. Under `"ask"`, ADR 0001 §8 accepts this residual.
- A child is dumpable again after its own `execve`, so this call does not protect it. The scrubbed
  environment of rule 1 protects the child instead.
- Only Linux has this control. On macOS, a same-user process can read the startup environment of
  another process through `KERN_PROCARGS2` and `ps`, and macOS has no equivalent of
  `PR_SET_DUMPABLE`. On macOS and Windows the call does nothing, and the guarantee is not claimed.
- A non-dumpable process writes no core dump.

`tests/non-dumpable.test.ts` shows the guarantee on Linux. A same-uid child reads the environment of
a process that is not marked, which proves that the test can see a leak. The same child then gets
`EACCES` on the environment, the memory and the fd links of the Coding Agent process. The test lifts
Yama's `ptrace_scope` 1 for its target. It checks the `mem` result only where dumpability alone
decides it: with no Yama, at scope 0, or at scope 1 once the lift succeeded. This part is skipped on
other platforms. If the tests run with `CAP_SYS_PTRACE`, `CAP_SYS_ADMIN` or `CAP_PERFMON`, it is
also skipped. A reader with one of them can pass at least one of the checks.

On every platform, the same file checks each failure of `markProcessNonDumpable` with a fake C
library. It also preloads `tests/support/fail-hardening.ts` into the executable, which makes the
hardening fail, and checks that the run exits 70 before it resolves the configuration.

## Dropping CAP_SYS_PTRACE

This step applies on Linux when `coding-agent run` uses `--approval-policy auto-approve`.
The process keeps its capabilities under `"ask"`. The drop follows the non-dumpable mark and
the [ancestor check](#ancestor-check), and precedes the first child. See the CDA-121 amendment of
[ADR 0001 §7](../../docs/adr/0001-tool-contracts-and-safety-policy.md) for the rule and its evidence.

The non-dumpable mark does not stop a reader that holds `CAP_SYS_PTRACE`, and root in a Modal
sandbox holds it. `src/ptrace-capability.ts` therefore removes the capability from the thread that
starts every child:

1. If the bounding set holds it, `PR_CAPBSET_DROP` lowers it. This needs `CAP_SETPCAP`.
2. `capset` clears it from the effective, permitted and inheritable sets, when one of them holds it.
   The kernel removes it from the ambient set as well.
3. `capget`, `PR_CAPBSET_READ` and `PR_CAP_AMBIENT_IS_SET` read every set back.

| Outcome | Exit code | Message |
| --- | --- | --- |
| The capability is in no set, or only in the bounding set of a user that is not root | continues | none |
| It is still in the effective, permitted, inheritable or ambient set, or in the bounding set of root | 2 | `CAP_SYS_PTRACE is still in the <set> set after the drop, ...`, with `docker run --cap-drop SYS_PTRACE` as one fix |
| The C library cannot load, or a call fails (`EPERM` from `PR_CAPBSET_DROP` and `EINVAL` from the ambient read are tolerated) | 70 | `cannot drop CAP_SYS_PTRACE, so no child can be started safely: <cause with errno>` |

The guarantee has these limits:

- Capabilities belong to a thread. Only the thread that runs the JavaScript changes, and it is the
  thread where `Bun.spawn` runs `vfork` and `execve`, so every child starts from the dropped set.
  Bun's helper threads keep the capability. They start no child.
- A user that is not root cannot lower the bounding set without `CAP_SETPCAP`, and its child gets no
  capability from that set, so the run goes on. Such a child can still regain the capability by
  running a setuid-root program or a file with file capabilities. The Coding Agent does not set
  `PR_SET_NO_NEW_PRIVS`, because that would break `sudo` for every Tool Call.
- On macOS and Windows the step does nothing.

`tests/ptrace-capability.test.ts` runs the decisions against a fake kernel on every platform, and
against the real kernel on Linux, where it reads the sets back from `/proc/thread-self/status`.
`tests/ptrace-capability-cli.test.ts` preloads `tests/support/force-ptrace-drop.ts` into the CLI
that Bun runs from source, not into the compiled executable, and checks both exit codes, that a refusal creates no output directory, and that the
interactive path is not refused.

`tests/ptrace-capability-proc.test.ts` shows the effect and needs root with `CAP_SYS_PTRACE`, so CI
skips it. A control that only marks itself non-dumpable is read by a root child; the Coding Agent
after the drop is not. To run it on a local machine with Docker:

```sh
docker run --rm --cap-add=SYS_PTRACE -e HOME=/tmp -v "$PWD:/repo" \
  -w /repo/packages/coding-agent oven/bun:1.4.2 \
  bun test tests/ptrace-capability-proc.test.ts
```

## Ancestor check

This check applies under `"auto-approve"` on Linux. If a process above the Coding Agent still
holds a provider credential, the Coding Agent refuses to run. This is the startup check of
[ADR 0001 §8](../../docs/adr/0001-tool-contracts-and-safety-policy.md). A launcher that starts the
Coding Agent as a child keeps the credential in its own `/proc/<pid>/environ`. A Tool Call child
runs as the same user, so it can read that file. Coding Agent cannot scrub or mark a process that
it did not start. The launcher must replace itself with the Coding Agent through `exec`, and this
check makes that rule a checked precondition.

`main` in `src/cli.ts` calls `checkAncestorCredentials` from `src/ancestor-credentials.ts` right
after the non-dumpable mark, before the [CAP_SYS_PTRACE drop](#dropping-cap_sys_ptrace) and before it
resolves the configuration. The order is deliberate: with the capability still held, the check can
read the environment of a root launcher that holds the capability itself, and a child cannot. That
makes the check stricter than the child. After the drop it would read as the child does, and on Modal
it did not refuse such a launcher (CDA-121, ADR 0001 §7). The check reads the parent from
field 4 of `/proc/self/stat`. For each ancestor up to the end of the chain, it reads
`/proc/<pid>/environ` and `/proc/<pid>/cmdline`. Then it reads the stat again and goes on to that
ancestor's parent. The credential variables are all the names in `PROVIDER_CREDENTIAL_ENV_VARS`
from `@coding-agent/ai`, not only those of the chosen provider. In the environment, a blank value
counts as none, by the rule of `readEnvCredential`. In the arguments, an assignment such as
`ANTHROPIC_API_KEY=sk-...` counts, because every process can read `/proc/<pid>/cmdline`.

The check has these outcomes:

- If an ancestor holds a credential, the run exits 2 and writes nothing. The message names the
  process ID, the process name and the variable, but never the value. The name is shown as UTF-8,
  and its control characters are escaped.
- If the environment of an ancestor is denied with `EACCES` or `EPERM`, the check goes on to the
  parent of that ancestor. A root-owned `init` and a non-dumpable process are examples. A Tool
  Call child has the same user and capabilities as the Coding Agent, so the child is usually denied
  the same file. Root is the exception, as the limits below say.
- If an ancestor exits after its first stat read, the check goes on to the parent from that read.
  The second stat read finds this case: the process is gone, or its start time (field 22) changed
  because another process reused the pid. The files read in between then do not count.
- If an ancestor exits before its stat is read, the kernel gives its child a new parent. The check
  reads the parent field of the child again and goes on from the new parent.
- If the stat of PID 1 cannot be read, the chain ends there. With `hidepid=invisible`, a user who
  is not root cannot see the `init` of root. No process is above PID 1.
- If the stat of another ancestor cannot be read, and the parent field of its child still names
  it, the run exits 70. `hidepid` causes this case for a process of another user, for example the
  `sshd` of root above an SSH session. The processes above it can still hold the credential, and
  the walk cannot find them. Run the Coding Agent where `/proc` has no `hidepid`, or as a user who
  can see that process.
- If `/proc/self/stat` cannot be read, or another read fails, the run exits 70. The check fails
  closed, because it cannot show that no ancestor holds a credential.

The check has these limits:

- It does not run under `"ask"`. ADR 0001 §8 accepts the residual there: the shell that exported
  the key stays a readable ancestor. Two controls bound that residual. The `read` tool is jailed to
  the Repository Root, so it cannot open a `/proc` path. Every mutating `bash` call waits for an
  Approval, so a human allows each command that can read `/proc`.
- It does not run on macOS or Windows. On those platforms `"auto-approve"` has no protection
  against an ancestor that holds a credential. On macOS a same-user process can read the startup
  environment of another process through `KERN_PROCARGS2` and `ps`. Run unattended evaluations
  under `"auto-approve"` in a Linux container, as ADR 0005 does.
- It walks only the ancestor chain. A sibling that holds the credential, such as another stage of
  a pipeline, stays the launcher's responsibility.
- It sees only the environment that `execve` gave each ancestor, and the arguments. An ancestor
  that set the variable after it started keeps it only in its memory. Examples are a shell where
  you typed `export ANTHROPIC_API_KEY=...`, and a Python launcher that sets `os.environ` and then
  calls `subprocess.run`. The check passes such a launch. If Yama allows it, for example at
  `ptrace_scope` 0, a same-uid Tool Call can still read that memory through `/proc/<pid>/mem`.
  Start the Coding Agent with `exec`, or pass the key only in the environment of the Coding Agent.
- For the same reason, Bun loads a `.env` file into `process.env`, but that does not change
  `/proc/<pid>/environ`.
- It does not protect a Coding Agent that runs as root with `CAP_SETUID` and `CAP_SETGID`, as in
  `sudo -E coding-agent run ...` or as root in a default Docker container. The shell behind `sudo`
  belongs to another user, so the check is denied its environment and passes over it. A Tool Call
  can take the uid and gid of that user and then read the environment. ADR 0001 §8 leaves this case
  out of scope. Run the Coding Agent as the user that holds the credential, or drop the two
  capabilities, for example with `docker run --cap-drop=SETUID --cap-drop=SETGID`.

`tests/ancestor-credentials.test.ts` checks every outcome with a fake `/proc` on every platform. It
also preloads `tests/support/fail-ancestor-check.ts` into the executable, which makes the check
fail, and checks that the run exits 70 and writes nothing. On Linux it also starts the executable
from two `/bin/sh` launchers that hold a credential. The first launcher runs `exec`, and the run
continues to the configuration. The second launcher stays as the parent, and the run exits 2. That
part is skipped on other platforms, so it runs in CI on Ubuntu.

The test runner is itself an ancestor of each run. If the shell that started `bun test` exported a
provider key, the check rightly refuses every run. `runnerChainIsClean` in
`tests/support/ancestor-chain.ts` finds this case, and the tests that need a run to get past the
check are then skipped. In CI, a test asserts that the runner's chain is clean, so a check that
wrongly refuses the runner fails instead of skipping.
