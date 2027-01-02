# Multi-Prompt Sessions and Session Resume

Status: accepted

Date: 2026-11-24

## Context

Stage 1 of Group 1 adds items 1 and 5 of the Pi feature gap: a conversation of many prompts, and
saving and resuming it. Until now the interactive path ran each Coding Task as an Agent Run that
started from an empty transcript, refused a submission while an Agent Run was active
([ADR 0004](./0004-package-apis-and-dependency-direction.md) §6), and kept nothing after Quit.

The stage 1 proposal of 2026-11-22 settled three points.
[CDA-147](https://datn-fit-hcmus.atlassian.net/browse/CDA-147) renamed Agent Session to Agent Run,
which frees Session for the conversation the person sees. Each prompt runs a new Agent Run seeded
with the Session's Transcript. Run Limits and Verification apply per Agent Run.

[Wayfinder: Stage 1 Group 1](https://datn-fit-hcmus.atlassian.net/browse/CDA-132) settled the rest.
Five research tickets came first:
[CDA-133](https://datn-fit-hcmus.atlassian.net/browse/CDA-133) on Pi's steering and follow-up
queues ([research](../research/pi-steering-and-follow-up.md)),
[CDA-134](https://datn-fit-hcmus.atlassian.net/browse/CDA-134) on Pi's session files
([research](../research/pi-session-files.md)),
[CDA-135](https://datn-fit-hcmus.atlassian.net/browse/CDA-135) on Claude Code's `--worktree`
([research](../research/claude-code-worktree.md)),
[CDA-136](https://datn-fit-hcmus.atlassian.net/browse/CDA-136) on lock files under Bun
([research](../research/cross-platform-lock-files.md)), and
[CDA-137](https://datn-fit-hcmus.atlassian.net/browse/CDA-137) on the key chords that reach the TUI
([research](../research/tui-key-chords.md)). The decisions followed:
[CDA-138](https://datn-fit-hcmus.atlassian.net/browse/CDA-138) (the Transcript an Agent Run starts
from), [CDA-139](https://datn-fit-hcmus.atlassian.net/browse/CDA-139) (Steers),
[CDA-140](https://datn-fit-hcmus.atlassian.net/browse/CDA-140) (the Prompt Queue),
[CDA-141](https://datn-fit-hcmus.atlassian.net/browse/CDA-141) (the Session file),
[CDA-142](https://datn-fit-hcmus.atlassian.net/browse/CDA-142) (the Session lock),
[CDA-143](https://datn-fit-hcmus.atlassian.net/browse/CDA-143) (Worktrees),
[CDA-144](https://datn-fit-hcmus.atlassian.net/browse/CDA-144) (the TUI prototype),
[CDA-145](https://datn-fit-hcmus.atlassian.net/browse/CDA-145) (the Session Controller and its
Actions) and [CDA-162](https://datn-fit-hcmus.atlassian.net/browse/CDA-162) (the command line). Each
resolution comment holds its evidence and its comparison with Pi, Claude Code, Codex, Gemini CLI and
OpenCode.

This record gathers what those decisions fix in Coding Agent and the Terminal UI. What they change
in Agent Core is recorded as amendments to ADRs 0002 to 0004, and ADR 0001 gains one (see
Consequences). Headless `coding-agent run` is unchanged: one Coding Task, no Prompt Queue, no
Session file, no Session lock and no Worktree
([ADR 0005](./0005-terminalbench-evaluation-protocol.md) §3).

## Decision

### 1. Sessions and Agent Runs

- A Session belongs to Coding Agent. It holds an id (a UUIDv4 with no kind prefix), its Repository
  Root, its Transcript, its system prompt, its Session name, the model its next Agent Run uses
  (§9.5) and its Prompt Queue. Agent Core knows nothing of it.
- Each Coding Task opens a new Agent Run, configured with the Session's Transcript as `transcript`,
  the Prompt Queue as `steers` and Coding Agent's `TranscriptWording` as `wording` (ADR 0002 §8,
  ADR 0004 §10). A Session has at most one active Agent Run, so nothing else writes its Transcript.
  After `run_settled`, the Session's Transcript becomes the settled run's `snapshot().transcript`;
  a run refused at open, or never started, leaves it unchanged.
- An Agent Run has exactly one Coding Task: the prompt that opens it, which is the first prompt or a
  Follow-up. A Steer belongs to the running Coding Task. A Follow-up is a new Coding Task, even when
  it says "continue".
- Run Limits and Verification apply to each Agent Run. Nothing limits a whole Session.
- The system prompt, Project Instructions included, is built when a Session is created and reused
  by every Agent Run in it (§4.7, ADR 0003 §5).

### 2. Model-facing wording

Coding Agent words every message it adds for the model, so changing a word never touches Agent
Core. Its `TranscriptWording` implementation, which Agent Core calls, and its crash patch (§4.8) use
the texts below. The system prompt's sentences about Sessions are in ADR 0003 §5.

**Closing Tool Results**, each with `isError: true`:

| Tool Call | Content |
| --- | --- |
| skipped after a cancellation | Not run: the person cancelled the Coding Task before this call started. |
| skipped after a failure or a Run Limit | Not run: the Coding Task ended before this call started. |
| stopped while running, with no result of its own within the Cancellation Grace Period | Stopped: the Coding Task ended while this call was running, and the call returned no result. It may have changed the repository partly. |
| still open when Coding Agent stopped unexpectedly (§4.8) | Not completed: Coding Agent stopped unexpectedly; this call may or may not have run and may have changed the repository partly. |

**Outcome Notes** are user messages of the form `<task_outcome status="…">…</task_outcome>`. Their
status and content are escaped as the `path` attribute of the Project Instructions wrapper is
(ADR 0003 §1), so quoted text cannot close the tag. A successful run gets none.

| Outcome | `status` | Content |
| --- | --- | --- |
| cancelled | `cancelled` | The person cancelled this Coding Task before it finished. Do not continue it unless they ask. Tools that were stopped may have changed the repository partly. |
| `LIMIT_EXCEEDED` | `limit_exceeded` | This Coding Task stopped before it finished: it reached the limit of {limit}. Its work may be incomplete. |
| `VERIFICATION_FAILED` | `verification_failed` | This Coding Task was not verified: {failure message}. |
| `MODEL_FAILURE`, `MODEL_PROTOCOL_ERROR` | `model_failure`, `model_protocol_error` | This Coding Task stopped before it finished because a model request failed. |
| `CANCELLATION_TIMEOUT` | `cancellation_timeout` | The person cancelled this Coding Task, but a tool did not stop in time and may still be changing the repository. |
| `INTERNAL_ERROR` | `internal_error` | This Coding Task stopped before it finished because of an internal error in Coding Agent. |
| cut off by a crash (§4.8) | `interrupted` | Coding Agent stopped unexpectedly while working on this Coding Task. Its work may be incomplete, and tools that were running may have changed the repository partly. |

{limit} names the breached limit from the failure's details: "30 model turns", "100 tool calls", "10
minutes of active work" (in seconds when the limit is not a whole number of minutes), or "3
consecutive failed tool calls". {failure message} is the `VERIFICATION_FAILED` message of ADR 0003
§5, such as `the verification command "bun test" timed out after 30000 ms`.

**Naming request** (§4.10). Its system prompt is "Name this coding conversation from its first
task. Reply with the name only: at most 6 words, in the language of the task, with no quotes and no
full stop." Its one user message is the first Coding Task's objective.

**Compaction Summary** (ADR 0013 §10). It is a `UserMessage` with string content, worded by Coding
Agent. A block that does not apply is left out, and no sentence comes before the notes. The system
prompt explains the tag (ADR 0003 §5). Coding Agent escapes the tags in the text that it wraps, as
ADR 0013 §10 says.

**Amendment (CDA-559).** `<user_messages>` holds the Person Messages of ADR 0013 §10, word for
word and oldest first, each in its own `<message>`. It opens with the sentence that counts the
messages left out, when any were. The current Coding Task's prompt is always copied whole, and it
is not repeated in `<user_messages>`.

```text
<compaction_summary>
{the notes the model wrote, trimmed}
<user_messages>
{N earlier messages from the person were left out., when any were}
<message>
{a Person Message, word for word}
</message>
</user_messages>
<current_task>
{the current Coding Task's prompt, word for word, when ADR 0013 §10 copies it}
</current_task>
<read_files>
{one path per line}
</read_files>
<modified_files>
{one path per line}
</modified_files>
</compaction_summary>
```

**Summary request** (ADR 0013 §9). Its system prompt is:

```text
You write the notes that replace the earlier part of a conversation between a person and a coding agent. The agent will see only your notes and the newest messages, and must carry on the work from them. Do not continue the conversation, do not answer anything in it, and do not call tools. Reply with the notes only.
```

Its one user message holds the blocks below, in this order. A block that does not apply is left out.
`<current_task>` goes in whenever a Coding Task is current. **Amendment (CDA-559).** The prompt
goes in whole, whatever its size, when it is a replaced message, and it is then named in
`<conversation>` and not sent there again. A prompt among the Kept Messages goes in cut to its
first 1,500 and last 500 characters, so that the request fits the Context Window. The Kept
Messages hold it whole (ADR 0013 §9). The escaping of the Compaction Summary applies to every block.

```text
<conversation>
{the replaced messages, serialized as ADR 0013 §9 says}
</conversation>

<previous_summary>
{the notes of the previous Compaction Summary, without its file lists or current_task}
</previous_summary>

<current_task>
{the current Coding Task's prompt}
</current_task>

{the instructions}

{the focus block}
```

The instructions of a first compaction:

```text
Write notes on the conversation in <conversation>, so that the agent can carry on without it. Use these Markdown headings, in this order:

## Goal
What the person wants. When <current_task> is present, it is the Coding Task in progress.
## Constraints and preferences
Every instruction and preference the person gave, including messages sent while a Coding Task ran. Where two conflict, keep the later one.
## Progress
### Done
### In progress
### Blocked
Include each earlier Coding Task and how it ended. A <task_outcome> message says when one did not finish.
## Key decisions
What was decided, and why.
## Next steps
What to do next, in order.
## Critical context
The exact file paths, names, commands, error messages and test results that the work depends on.

Keep paths, names, commands and error text exactly as they appear. Leave out finished work that later work does not need. Write in the language the person writes in, in at most about 1,500 words.

Coding Agent keeps the person's own messages word for word beside your notes, in <user_messages> and <current_task>, so the notes need not repeat them.
```

**Amendment (CDA-559).** The last paragraph of the instructions is new: Coding Agent copies the
Person Messages itself, so the notes can describe them and need not copy them.

A repeated compaction uses the same instructions, with this first paragraph instead:

```text
<previous_summary> holds the notes written when this conversation was compacted before. Update them with the conversation in <conversation>: keep what is still true, add what is new, move finished items to Done, and remove what is no longer true. Use these Markdown headings, in this order:
```

The focus block comes only with a Manual Compaction whose focus text is not empty (ADR 0013 §11):

```text
<focus>
{the person's text}
</focus>
The person asked for this compaction and wants the notes to keep the points in <focus> in particular.
```

### 3. Prompt Queue

#### 3.1 Shape and ids

- The Prompt Queue belongs to the Session. It holds two first-in, first-out lists, Steers and then
  Follow-ups. An item is `{ id, text }`.
- Coding Agent issues the id when an item enters, as `queued-<uuid>`. The id names no kind, because
  an item can change kind (§3.4, §3.6) and keeps its id. It is the id `SteerSource.take()` returns
  and `steer_taken.steerId` carries. Agent Core carries no Follow-up id: Coding Agent removes a
  Follow-up and opens its run itself.
- Text that is empty or only whitespace is never queued. There is no length cap.

#### 3.2 Taking Steers

The Prompt Queue implements Agent Core's `SteerSource` (ADR 0002 §8). `take()` removes and returns
the head Steer, or returns nothing when there is none or the head Steer is being edited (§3.6). It
is synchronous and the run commits the Steer in the same tick, so a queued item is either still in
the queue or already taken.

#### 3.3 When a Follow-up starts

- The queue moves on only after a run settles `succeeded`. The head Follow-up then opens a new Agent
  Run right after `run_settled`, with no delay, as that run's Coding Task.
- After any other outcome (cancelled, a failure code, `LIMIT_EXCEEDED`) nothing starts and the
  Follow-ups wait. There is no paused state and no resume Action: the person starts a run (§3.8),
  and when it succeeds the queue moves on again. Follow-ups chain like `&&`: "add tests" queued
  after "implement X" should not start on a state the person did not plan for.
- A run refused at open puts its Follow-up back at the head with the same id, adds a Session notice
  (§7.2), and the queue does not move on.

#### 3.4 Steers left when a run settles

- A run can settle without taking a waiting Steer: after a failure, a cancellation or a Run Limit,
  after a decided Verification, and at a Candidate Completion that verifies because another Model
  Turn would breach a limit (ADR 0002 §8). In each case every waiting Steer becomes a Follow-up at
  the head of the Follow-ups, keeping its id, text and order, and §3.3 decides whether it starts.
  After a success it therefore opens the next run at once, with fresh Run Limits.
- While no Agent Run is active, the Prompt Queue therefore holds only Follow-ups.

#### 3.5 After `CANCELLATION_TIMEOUT`

Nothing starts by itself (§3.3), and the person may start a run. A Session notice says that a tool
may still be changing the repository, and the Outcome Note tells the model.

#### 3.6 Send now, edit and delete

- Send now is offered on Follow-ups only. While a run is active, the Follow-up becomes a Steer at
  the tail of the Steers with the same id, so Steers are taken in the order they became Steers.
  While no run is active, it opens a new Agent Run now, ahead of the other Follow-ups. No action
  turns a Steer back into a Follow-up.
- Edit is in place: the item keeps its id, kind and place, and nothing takes it while it is being
  edited. A head Steer being edited makes `take` return nothing, so Steers keep their order; a head
  Follow-up being edited makes the queue wait. If the last run succeeded and no run is active when
  that edit ends (`queue.editEnd`, or `queue.delete` of that item), the head Follow-up opens its run
  at once, as after `run_settled` (§3.3). Saving replaces the text, abandoning keeps it, and saving
  empty text is refused. A Steer being edited when its run settles becomes a Follow-up and stays in
  edit.
- Delete removes the item by id. Deleting the item being edited ends the edit.

#### 3.7 Losing the race

Taking a Steer and starting a Follow-up's run are synchronous in Coding Agent, so each action either
lands first or finds its id gone. Send now, edit and delete name an id. If it is no longer queued,
the action is refused with `already_taken` for a Steer or `already_started` for a Follow-up (§7.3)
and nothing else changes. An edit can lose only when it begins. A taken Steer cannot be undone; the
person sends another.

#### 3.8 Submitting while no run is active

Both submit keys open a run with the typed text at once, whatever is waiting. The waiting Follow-ups
move on after it succeeds.

#### 3.9 A cancel names its Agent Run

- A client's cancel names the Agent Run it showed when the key was pressed. A cancel for a run that
  has settled changes nothing and is refused with `settled`, so an Esc meant for a run that succeeds
  just as its Follow-up starts does not cancel the Follow-up. A signal still cancels whatever run is
  active.
- A Steer typed just as a run settles may be taken by the next Follow-up's run. Its text still
  reaches the model in order.

#### 3.10 Lifetime

- The Prompt Queue lives in memory only, and the Session file does not record it.
- Quit, a new Session or a resume while Follow-ups wait discards them after a confirmation that
  gives their count (§7.4). Switching Session while a run is active is out of scope, so this happens
  only while no run is active. A signal or a crash discards them without asking.

### 4. Session file

#### 4.1 What it records

- One Session file per Session. Line 1 is a header; every later line is a Run Event or a record of
  Coding Agent's own.
- Every Run Event is written except `assistant_content_delta`, `tool_execution_progress` and
  `verification_progress`, the set `events.jsonl` leaves out (ADR 0005 §4). Written events keep
  their `sequence`, so omissions show as gaps.
- The Transcript is derived from the events that carry its messages (§4.6), and the Session view is
  redrawn from the same events (§4.9). Usage comes with them: each Model Turn's on
  `model_turn_completed`, each run's totals on `run_settled`.

#### 4.2 Lines and versions

Every line is a JSON object with `schemaVersion` and `record`. Version 1 is the default
unless a record specifies another version.

**Amendment (CDA-636, CDA-646).** Save every Advisor Review, skip and failure for redraw on
Resume. Only the line carrying points actually returned to the working model requires version
5. An older reader must refuse Resume instead of omitting that message from the Transcript.
Use the lowest readable version for other review lines. Sessions without reviews keep their
versions. The reader accepts versions 1 through 5 together, including version 4 for pruning
(ADR 0013 §18.7).

| `record` | Fields beside `schemaVersion` and `record` | Written |
| --- | --- | --- |
| `header` | `sessionId`, `createdAt`, `repoRoot` (canonical) | as line 1 |
| `event` | ADR 0002's envelope: `runId`, `sequence`, `occurredAt`, `type`, `data` | for each Run Event of §4.1 |
| `system_prompt` | `occurredAt`, `text`, `codingAgent` (`version`, `commit`), `tools` (sorted names), optional declaration hash and redaction mark (CDA-635) | at creation and on the changes in §4.7 |
| `name` | `occurredAt`, `name`, `usage` (the naming request's) | when the model names the Session (§4.10) |
| `interrupted` | `occurredAt`, `runId`, `toolResults` (one `{ providerToolCallId, message }` per call it closes), `outcomeNote` | once for each run a crash cut off (§4.8) |
| `compaction` | `occurredAt`, then the data of `compaction_completed`: `compactionId`, `outcome`, `summary` and `cutPoint` on `completed`, `failure` on `failed`, `usage?`, `details?` and `subscriptionBacked?` (**Amendment (CDA-389)**) | at the end of each Manual Compaction, whatever its outcome (§12) |
| `reasoning` | `occurredAt`, `assistantMessageId`, `text` | just before the `assistant_message_completed` of a message whose reasoning streamed (§4.9) |
| `extension_entry` | `occurredAt`, `extension`, `customType`, `data` | when an Extension appends state via `api.appendEntry` ([ADR 0011](./0011-extensions-api.md) §6); never shown to the model or in the Session view |
| `session_model_selected` | `occurredAt`, `model` (`provider`, `id`), `kind` (`physical` or `virtual`) | **Amendment (CDA-372).** at the first Coding Task accepted for starting, and when the selection it records changes (§4.11); version 3 |
| `coding_task_submitted` | `occurredAt`, `submissionId`, `text` | **Amendment (CDA-372).** when a Coding Task is accepted for starting, before its Agent Run opens (§4.5); version 3 |
| `coding_task_not_started` | `occurredAt`, `submissionId`, `reason` | **Amendment (CDA-372).** when no Agent Run opened for an accepted Coding Task; version 3 |
| `routing_call_started`, `routing_call_completed` | `occurredAt`, `callId`, `submissionId`, `virtualModel`, `physicalModel`, `subscriptionBacked?`; the second adds `outcome` (`completed`, `failed` or `cancelled`), `usage?` and `accountingComplete` | **Amendment (CDA-372).** around each model call a Virtual Model makes while routing ([ADR 0011](./0011-extensions-api.md) §7.2); version 3. **Amendment (CDA-385).** Both live and on Resume, each call adds its `usage` to Session Usage once. The cost becomes unknown when `accountingComplete` is false, or when a started call has no completed line. A call that fails because its credential cannot be resolved, such as a failed Key Command, sends no request, so its `accountingComplete` is true and it adds nothing. Any other call without a final answer that reports `usage` is incomplete |

- Times are ISO-8601 strings, as `occurredAt` is, so every line has a time.
- The file is linear, with no `id` and `parentId` tree. Branching is not in stage 1; a tree would be
  a new record type.
- Reading: a line with an unknown `record` is skipped. A file with a higher `schemaVersion` is
  listed and its resume refused as newer. A malformed last line is a cut tail and is ignored, and a
  resumed Session drops it from the file just before its first append (CDA-193). A malformed line
  elsewhere marks the file damaged: it is listed and its resume refused.
- `events.jsonl` does not change. The two files share the envelope serializer and the redactor, only
  Session file lines carry `record`, and each file numbers its `schemaVersion` on its own.
- Unlike `events.jsonl` (ADR 0005 §4), the Session file keeps a Tool Result's validated `details`
  on `tool_call_completed`, as optional JSON beside the rest of the Tool Result, as
  [CDA-155](https://datn-fit-hcmus.atlassian.net/browse/CDA-155) decided for saved Sessions. The
  model never sees them, so the Transcript does not depend on them.
- Summary compaction records and their start and completion events retain version 2. See §12
  for the later pruning amendment.
- **Amendment (CDA-372).** The five records above and a `run_started` event line carrying
  `submissionId` beside the envelope use version 3. The Run Event keeps its meaning. None of
  these additions enters the Transcript. Version is per line, so a version 1
  or 2 file is upgraded by appending: nothing before the first version 3 line is rewritten, and
  listing and inspecting a Session never write. A build that reads only version 2 sees a version 3
  line, lists the Session as newer and refuses its resume (above), so it never resumes with a model
  other than the selected one.
- **Amendment (CDA-372).** A Coding Task that opened no Agent Run is listed and shown, never sent
  again: a `coding_task_submitted` with a `coding_task_not_started` after it, or with no outcome at
  all because Coding Agent stopped first (read as not started, with no record added), is a
  submission without an Agent Run. A `run_started` carrying its `submissionId` ends it, and the
  Session view shows the task once.

#### 4.3 Location and file name

- `<CODING_AGENT_HOME>/sessions/<folder>/<time>_<id>.jsonl`. `CODING_AGENT_HOME` defaults to
  `~/.coding-agent`, with the home folder from `os.homedir()` (`%USERPROFILE%` on Windows).
- There is one folder per canonical Repository Root, not per git top level, because a Repository
  Root need not be a git repository. A Worktree is its own Repository Root (§6.10).
- `<folder>` is the root's basename with each character outside `A-Za-z0-9._-` replaced by `_` and
  cut to 40 characters, then `-` and the first 12 hex digits of the SHA-256 of the canonical
  Repository Root. On Windows the path is lowercased before hashing, because NTFS ignores case; Git
  Bash, MSYS, Cygwin and WSL drive paths are normalized before resolution. The suffix also keeps
  reserved names such as `CON`, and trailing dots, off the end.
- `<time>` is the creation time in UTC ISO-8601 with `:` and `.` replaced by `-`, since Windows
  forbids `:`. `<id>` is the Session id.
- The longest path is about 155 characters plus the user name, under `MAX_PATH`.

#### 4.4 Credentials and file modes

**Amendment (CDA-360).** Session records and projected Session entries keep schema field names,
discriminators, timestamps, agent generated IDs, and Thinking Levels when they match a credential. Model
references, tool names, provider Tool Call IDs, and free text (including Approval and cancellation
reasons), unknown field names, and keys and values in open maps such as tool details and raw provider
usage are still masked. The Session file format is unchanged.

Where a tool printed the key, the resumed Transcript differs from what the model saw.

- Files are created `0600` and folders `0700`, passed on every OS. Windows keeps only the read-only
  bit, so there the profile's ACL protects them.

#### 4.5 Writing

- The file is created with `wx` at the first `run_started`, together with the header and the
  `system_prompt` record held since the Session was created. A Session quit before its first Coding
  Task leaves no file.
- **Amendment (CDA-372).** The file is created at the first Coding Task accepted for starting, not at
  its `run_started`, and before any routing: the header, the `system_prompt` and the records held
  since the Session was created come first, then the `session_model_selected` of the model in use,
  then the `coding_task_submitted`. The Agent Run opens after that, so a Coding Task whose run
  cannot open leaves its prompt in the file, followed by a `coding_task_not_started` with the
  reason. The Run Events of that run are not saved, since it never started: no Agent Run is made up
  for it. A draft, a model or Thinking Level change, or an empty prompt in a new Session creates no
  file. A write that fails keeps §4.5's rule.
- Each line is appended synchronously as Coding Agent receives it, with no fsync, so a kill loses at
  most the line being written. Only the holder of the Session lock writes (§5).
- On Windows an append that fails with `EBUSY` or `EPERM`, as when an antivirus or indexer holds the
  file, is retried up to 3 times over about 100 ms, and so is the creation (CDA-191).
- A write that still fails stops writing that file for the rest of the process and adds a Session
  notice. The Session goes on in memory, and the file reads like a crash at that point (§4.8). An
  Agent Run whose event stream ends without `run_settled` stops the file in the same way, since no
  Transcript could be derived from a file in which a later run follows it (CDA-191).

#### 4.6 Deriving the Transcript

Agent Core exports `transcriptFromRunEvents`, a pure function from one Agent Run's Run Events to the
messages that run appended (ADR 0004 §10). Coding Agent joins the runs in file order and adds the
messages of each `interrupted` record where it stands: its Closing Tool Results, then its Outcome
Note.

#### 4.7 System prompt

- A new Session builds its system prompt from the current files and keeps it in a `system_prompt`
  record.
- **Amendment (CDA-635, CDA-644).** Hash the ordered, provider-neutral Tool Declarations as
  sent, including names, descriptions and parameters. For Resume, `/reload` and registry changes,
  compare just before the next Agent Run after any MCP wait (ADR 0021 §5.1). Fall back to
  comparing names only on records without a hash.
- Equal declarations preserve the saved prompt and Reasoning Blocks on Resume or a registry
  change. Editing `AGENTS.md` alone has no effect there. On `/reload`, rebuild with the tools
  then present and compare text even if declarations match. Changed text or declarations, a
  missing record or a different version or commit on Resume require a fresh prompt record.
  Source builds compare `null` commits as equal. Give the notice when rebuilding.
- Mark a stored line only when redaction changed its message or system prompt text. Live requests
  keep the original. On Resume, a mark on or after the latest `system_prompt` causes one new
  `system_prompt` with the stored text unchanged. It already contains `[redacted]`, so it gets
  no mark and later Resumes do not repeat the break. A later rebuild reads the files again and
  may earn a new mark. Both hash and mark are optional without migration or a version bump.

- **Amendment (CDA-531).** Newer Claude models bind each thinking block to the system prompt and the
  tools it was produced with, and refuse it with HTTP 400 after either changes. So each time a
  Session with messages gets a new `system_prompt` (`/reload`, a tool registry change or Resume),
  the Reasoning Blocks of Claude models before it are emptied in the Transcript. Resume applies the
  same rule to the entries before the latest stored `system_prompt`, which repairs Sessions saved
  before this change. The Session file keeps the blocks.

#### 4.8 After a crash

- On load, a run with `run_started` but neither `run_settled` nor an `interrupted` record was cut
  off, by a crash, a failed write or an event stream that ended early (§4.5). Coding Agent appends
  one `interrupted` record for it, the newest run's first when several are open, since only that run
  can have an unanswered Tool Call (CDA-194). The record holds a Closing Tool Result in §2's wording
  for each `tool_call` block of the run's derived Transcript (§4.6) that has no `tool_result`, keyed
  by the block's provider Tool Call id, and the Outcome Note with `status="interrupted"`. A crash
  can fall between `assistant_message_completed` and its `tool_call_queued` lines, so queued calls
  alone are not enough, and a call that was never queued has no Agent Core id.
- Coding Agent writes the record before the first new Agent Run, because `openAgentRun` refuses a
  Transcript with an unanswered Tool Call (ADR 0002 §8), and adds a Session notice. Each resume adds
  the notice again until a later Coding Task has started, since notices are not stored (CDA-194).
- Coding Agent never writes Agent Core's events itself: their `sequence` and payloads belong to
  Agent Core.
- A run still going in another terminal looks the same, so only the holder of the Session lock
  writes the record (§5.5).

#### 4.9 Redraw

- From an empty `TuiModel`, every stored line passes in file order through the projection of Session
  log entries (§7.2): each Run Event as it arrived, and each `interrupted` and `reasoning` record
  where it stands. Stored `details` go through the same projection, so an edit's diff is redrawn
  without rereading the edited file.
- An `interrupted` record ends what its run left unfinished: a streaming Assistant Message, a
  queued, awaiting or executing Tool Call (shown with its Closing Tool Result) and a running
  Verification become `cancelled`, the run's outcome becomes `interrupted`, and no pending Approval
  survives. Each Closing Tool Result finds its row by the provider Tool Call id that
  `tool_call_queued` carries; a call that was never queued has no row, so its result reaches only
  the Transcript. What the run did after its last stored line is not known, so an `interrupted`
  outcome always says that partial changes are possible and never that the workspace is unchanged
  (CDA-194).
- Coding Agent writes one `reasoning` record per Assistant Message whose reasoning streamed, so the
  redraw can put that reasoning back on its entry. No adapter streams displayable reasoning today,
  so none is written until one does.
- **Amendment (CDA-363).** A resumed Session sends stored Reasoning Blocks under the same rule as
  ADR 0004 §10. They live inside the existing `assistant_message_completed` record. Credential
  redaction takes precedence over replay. The writer drops a Reasoning Block whose contents
  redaction would change. Reasoning Blocks stay out of the Session view and the display-oriented
  `reasoning` record.
- Notices are not stored. After a resume the only Session notices are the crash notice and the
  rebuild notice of §4.7, when they apply, besides the startup notices of §5.8 and §6.11. A rebuild
  notice is followed by one for each Project Instructions candidate that the rebuilt prompt skips, as
  in a new Session (CDA-193). There is no `resumed` record and no separator, and the view opens at
  the bottom.

#### 4.10 Session name

- Until the model names it, a Session's name is the first non-empty line of its first Coding Task
  with whitespace collapsed, cut to the row width where it is shown.
- **Amendment (CDA-375).** When the first physical Model Turn starts, Coding Agent sends §2's
  optional naming request to that physical model if available (§9.5). It runs beside the Agent Run
  with no tools and a 30 s timeout. **Amendment (CDA-368).** Naming requests Thinking Level `off` where the model supports
  it and omits the level otherwise. Coding Agent requests an output cap of 1,024 tokens for
  `anthropic` before applying the model's known Output Limit
  ([ADR 0004 §2](./0004-package-apis-and-dependency-direction.md)). The other providers keep their
  default. OpenAI reasoning models reject `max_tokens`, and a model that reasons first can spend
  a small cap before it writes the name.
- Only an answer that ended with `end_turn` or `stop_sequence` names the Session. Any other finish
  reason, such as `max_output_tokens` or `content_filter`, can cut the answer, so it is a failure.
- The answer's first line, with control characters and quotes removed, redacted and cut to 60
  characters, is written as a `name` record with the request's usage. The latest `name` record wins.
- The request is not part of an Agent Run: it counts against no Run Limit and emits no Run Event. A
  failure, the timeout, an empty answer or a Quit first writes no record, and the first line stays
  the name without a notice. Resume never asks again. There is no rename Action in stage 1.

#### 4.11 The Session's model

- A Session's recorded model is the model of its last Model Turn, which `model_turn_started` records
  with its provider. One Session can mix models. Which model a start or a resume uses is §9.5's.
- **Amendment (CDA-372).** The Session's selection, the model chosen for its next Coding Task, is
  kept apart from the model its last Model Turn used. The latest `session_model_selected` is the
  selection, whether `physical` or `virtual`, and a later Model Turn never replaces it: a Virtual
  Model stays selected while `model_turn_started` records the physical model that ran. A saved
  identity is looked up exactly and never resolved again. A Session with no `session_model_selected`
  takes its selection from its last `model_turn_started`, as physical, and nothing is written for it
  until its next Coding Task is accepted (§4.5), which saves the selection first. A model given on
  the command line for a saved Session is saved as its selection once the Session is open, with no
  Coding Task needed, and counts as activity (§4.12). When Ctrl+R keeps the current model because the
  picked Session has none or an unusable one, that Session's saved selection stays until a Coding
  Task is accepted. Coding Agent's own requests use the model of the last Model Turn, not the
  selection.
- **Amendment (CDA-375).** A deliberate selection also saves the effective model immediately for a
  saved Session, including when confirming the model temporarily retained after Ctrl+R. A CLI
  override also writes an explicit selection when it matches a legacy Session's last Model Turn.
- **Amendment (CDA-378).** A Session takes its Thinking Level from the latest
  `model_turn_started`, including omission for the Model Provider's default. At initial opening,
  `--thinking` takes precedence. A Session with no Model Turn takes the selected Scoped Model's
  level, then Effective Settings' `defaultThinkingLevel`, then the provider default. Ctrl+N keeps
  the selected model and applies the new Session's level precedence. Ctrl+R uses the target
  Session's last turn or the same no-turn precedence. A model change takes the target Scoped
  Model's level or carries the current level. An unsupported carried level moves to the nearest
  lower non-`off` level, then to the nearest higher level. Unsupported `off` takes the lowest
  supported level. A model with no declaration uses the provider default. An adjustment adds a
  Session notice. An unexecuted level choice stays in memory. Agent Runs keep the model and level
  chosen when they opened. Legacy Model Turn completions without `subscriptionBacked` retain
  unknown subscription attribution and their original Usage.
- **Amendment (CDA-516).** A Session can have no model (§9.5). Nothing is saved for that, and a
  resumed Session keeps the selection its file records. `--thinking` still gives its Thinking
  Level at the initial opening, then its last Model Turn, then `defaultThinkingLevel`. The first
  model selected takes its Scoped Model's level or carries that one, as at any model change.
- **Amendment (CDA-382).** A Scoped Model's level applies when a Session with no Model Turn opens
  and at each model change, including a cycle. When several entries name one model, the first one
  gives the level, even if it has none. At a model change, an entry with no level carries the
  current level. At startup the Scoped Models resolve after `session_start`, for the level and the
  startup notice alike.
- The Google adapter sends a Provider Signature only when the Assistant Message's model equals the
  request's (ADR 0004 §10). Gemini 3 validates signatures only in the current turn, and a resumed
  run starts with a new Coding Task, so the signatures it drops sit in earlier turns. Google's
  placeholder signature is not used.
- Unverified, and not affecting resume: whether OpenRouter's path to Gemini models, which carries no
  signature, works in Gemini 3 tool loops.

#### 4.12 Listing

- A Repository Root's Sessions are the `*.jsonl` files in its folder whose header `repoRoot`
  matches, each read in full. An entry gives the Session name, the last activity, the number of
  Coding Tasks (`run_started` lines, so Steers do not count), the Session's model, and a status
  (§7.6).
- **Amendment (CDA-375).** Last activity is the timestamp of the last activity record. System
  prompt rebuilds, interrupted-run repairs and Extension state entries do not change the order
  of Sessions in history.
- Entries are ordered by newest activity, and `--continue` uses the same order, not file mtime. Only
  a newer file, whose lines this build cannot read, is placed by its mtime (CDA-193).
- Damaged and newer files are listed and marked. One listing function serves `session.list` and
  `coding-agent sessions`.
- **Amendment (CDA-372).** The Session's model in an entry is its saved selection (§4.11), which counts
  as activity like a Coding Task. An entry also gives the number of Coding Tasks that opened no
  Agent Run when there is one. Listing reads only.

#### 4.13 Accepted limits

- A moved or renamed repository orphans its Sessions, except through `--session <id>` (§9.2).
- Nothing deletes old Session files. Deleting a Session means deleting its file, and the README says
  where the files are. Retention waits for a settings file.

### 5. Session lock

#### 5.1 Form and holder

- One lock file per open Session, created with `wx` and holding an owner record. Liveness comes from
  `process.kill(pid, 0)`, the hostname and the boot time. It needs only `node:fs` on Linux, macOS
  and Windows. Coding Agent owns the lock; Agent Core knows nothing of it.
- Every interactive Coding Agent holds exactly one Session lock, on its current Session, from the
  moment that Session exists. A new Session takes it at creation, before its file exists; a resumed
  Session takes it before its file is read. It is released on a Session switch or at exit.
- Headless takes no lock, is not detected and detects nothing.

#### 5.2 Place and record

- The lock is `<id>.lock`, beside the Session file in the Repository Root's sessions folder. It has
  no `<time>`, because the lock exists before the file. The folder is created `0700` when the first
  lock is taken, so a Quit before any Coding Task can leave an empty folder.
- The record is one JSON object: `schemaVersion: 1`, `instanceId` (a random UUID per process),
  `pid`, `hostname`, `bootTime` (`Date.now() - os.uptime() * 1000`), `repoRoot`, `sessionId` and
  `acquiredAt`. There is no process start time, for want of a cross-platform API.
- It is written with `openSync(path, "wx", 0o600)`, then the record, then close. On Windows a `wx`
  that fails with `EPERM` (a delete still pending right after another process released the lock) is
  retried up to 3 times over about 100 ms.

#### 5.3 Held or stale

- A lock is stale only when its `hostname` is this machine's and one of these holds: its `bootTime`
  differs from ours by more than 60 s; `process.kill(pid, 0)` throws `ESRCH`; or its `pid` is our
  own PID and its `instanceId` is not ours.
- Every other lock is held, including on `EPERM` (an elevated process or another user's), for
  another host (a remote PID means nothing here), and with a higher `schemaVersion`.
- An empty or unparsable lock, as in the instant between `wx` and the write, is held by an unknown
  owner while its mtime is under 10 s old, and stale after that.
- The 60 s tolerance absorbs a stepped wall clock, which moves the computed boot time; a tight
  tolerance could make a live holder look rebooted. A crash plus a reboot within 60 s of the
  previous boot is negligible.
- One pure function decides, from the record and injected probes: the `kill` result, the hostname,
  the boot time, the clock and the mtime.

#### 5.4 Taking a lock

- With no lock yet, `wx` wins or loses. The loser reads the record and reports the Session as open
  elsewhere.
- A stale lock is taken over under a guard, as git's `gc` does: create `<id>.guard` with `wx`
  holding the same record, re-read the lock and unlink it only if its bytes equal the ones judged
  stale, then `wx` our own lock and remove the guard. The final `wx` can still lose to a fresh
  opener, which then holds the Session, and the loser reports open elsewhere.
- A held guard is retried every 50 ms for up to 1 s, after which the Session counts as open
  elsewhere. A guard judged stale by §5.3, or older than 10 s, is deleted. That deletion can race
  only with a crash inside the guard's few milliseconds and two reclaimers at once, which is
  accepted.
- A takeover shows no notice. The crash notice (§4.8) appears when a run was cut off.

#### 5.5 Order, release and signals

- Resume takes the lock, then reads the file, then appends the `interrupted` patch, then redraws.
  The file is read after the lock because the previous holder may have appended until it released.
- A switch, to a new Session or a resumed one, takes the new lock first and releases the old one
  after. If the new lock is held, the person stays in the current Session.
- The lock is released only after the last line is written: on Quit, on a Session switch, and in a
  synchronous `process.on("exit")`. Releasing reads the lock and unlinks it only if its `instanceId`
  is ours. Released before `run_settled`, it would let another terminal patch that run as
  `interrupted` while this one still writes it.
- The interactive path adds SIGHUP (a closed terminal) to SIGINT and SIGTERM: cancel, settle, write,
  release, exit 130. Windows kills a process about 10 s after its console closes, and the default
  Cancellation Grace Period is 5 s, so a cancelled run usually settles and releases in time;
  otherwise §5.3's PID rule clears the lock. Headless keeps its signal handling.
- SIGKILL, a crash or a power loss leaves the lock for §5.3 to judge.

#### 5.6 Refusals

- `--continue` on a held newest Session exits 2 before the TUI draws: "The latest Session, "fix
  login redirect", is open in another terminal (PID 4242). Quit it there, or use --resume to pick
  another Session. If no Coding Agent is running as PID 4242, delete <path>." For another host the
  PID reads "(PID 4242 on build-01)". `--session <id>` on a held Session gets the same refusal,
  naming that Session. When the lock names no owner that this build can read, the refusal and the
  listing leave out the PID (CDA-193).
- The lock's path is the escape hatch for a reused PID, as git's message is for `index.lock`. There
  is no takeover flag or Action in stage 1.
- In the Session picker a held row is dimmed. The cursor can land on it, and Enter shows a one-line
  notice and keeps the picker open. A row that looked free but whose lock another terminal took
  first turns dimmed, with a notice that it was just opened elsewhere. The Session this process
  holds is shown as current.

#### 5.7 Listing

The Session picker and `coding-agent sessions` read `<id>.lock`, if present, for each `<id>.jsonl`
and apply §5.3. They never delete or take over a lock, so a stale lock leaves its Session free to
pick. The state is read when the list is built and is not refreshed while it is shown.

#### 5.8 Another Coding Agent on the same Repository Root

- After taking its lock, a starting Coding Agent reads the `*.lock` files in its lock's folder and
  keeps the held ones whose `repoRoot` equals its own, compared as §4.3 hashes it, minus its own
  `instanceId`. Taking the lock before reading means two simultaneous starts see each other.
- Only equal Repository Roots count. Nested roots are not warned, and git top levels are not
  compared, since a Repository Root need not be a git repository.
- It adds one Session notice, once per process start: "Another Coding Agent is running in ~/shop
  (PID 4242, Session "fix login redirect")." With more than one it gives the count and the newest
  holder. It names the path, because "this directory" is wrong when `--repo-root` points elsewhere,
  and it leaves out the Session part when the holder's Session has no file yet.
- It is not repeated on a new Session or a resume, the instance that started first is not told, and
  it is not stored.

#### 5.9 Failures and accepted limits

- When the lock cannot be written for any reason but `EEXIST`, such as a read-only home or a full
  disk, a new Session goes on in memory with the Session notice "Sessions are not saved: <error>"
  and writes no Session file, since a write without the lock would break the single-writer rule. A
  resume is refused with the error: exit 2 for `--continue` and `--session`, a notice in the picker.
- A Session file write that fails later (§4.5) keeps the lock until a switch or exit.
- A reused PID keeps a dead lock held until reboot, and the refusal's path is the way out. Windows
  can reuse a PID as soon as its process ends, so there the PID check carries more of the weight.
- There is no sweep: a crash leaves one lock, replaced when its Session is next opened.
- `wx` on a network file system is untested. Coding Agents with different `CODING_AGENT_HOME`s do
  not see each other, and headless runs are not seen.

### 6. Worktrees

The starting checkout is the git working tree that holds the Repository Root Coding Agent was given,
the working directory by default.

#### 6.1 Location

- `--worktree [name]` creates the Worktree at `<CODING_AGENT_HOME>/worktrees/<folder>/<name>/`.
- `<folder>` is keyed by the repository's shared git directory (`git rev-parse --git-common-dir`),
  so the main checkout and every linked worktree of one repository share it. It takes §4.3's form: a
  readable part, `-`, and the first 12 hex digits of the SHA-256 of the canonical shared git
  directory, lowercased on Windows before hashing. The readable part is the main working tree's
  basename (the shared git directory's parent when that directory is named `.git`), or, for a bare
  repository, the shared git directory's basename without `.git`.
- `worktrees/` and each `<folder>` are created `0700`. Git creates each Worktree folder itself.
- Nothing appears in the repository, and isolation runs both ways: the main checkout's tools and
  Path Jail never see the Worktree, and the Worktree's never see the main checkout.

#### 6.2 Base and branch

- A new Worktree starts from the HEAD of the starting checkout, which is a linked worktree's own
  HEAD when Coding Agent starts in one. There is no fetch, so no network and no credential prompt,
  and unpushed commits come along. No flag picks another base in stage 1.
- Uncommitted changes in the starting checkout are not in the Worktree; the creation notice says so
  (§6.11).
- The branch is `coding-agent/<name>`. It never collides with the person's branches, and cleanup can
  tell its own branches apart. Under the team's branch convention, push with
  `git push origin HEAD:CDA-12-...` or rename the branch first.

#### 6.3 Names

- A given name is 1 to 40 characters of lowercase letters, digits and `-`, starting and ending with
  a letter or digit, and not a Windows device name (`con`, `prn`, `aux`, `nul`, `com1` to `com9`,
  `lpt1` to `lpt9`). It is then a valid folder name on all three OSes and a valid ref component, and
  no two names differ only in case. Anything else is a usage error, exit 2.
- With no name, Coding Agent generates `<adjective>-<noun>-<4 hex>`, such as `bold-oak-a3f2`, from
  short word lists in its source, and generates again when the name clashes with an existing
  Worktree folder or branch.

#### 6.4 Starting and refusals

- `--worktree` is interactive only: `coding-agent run --worktree` is a usage error, exit 2.
- Before the TUI draws, Coding Agent exits 2 with "--worktree needs a git repository: <root> is not
  in one" outside a git working tree, bare repositories included; "--worktree needs a commit to
  start from" in a repository with no commits; and "--worktree needs git, which was not found on
  PATH". There is no hook for other version control systems.
- Order: resolve the repository and the Session's Repository Root (§6.6), canonicalizing from the
  deepest existing parent as ADR 0001 §2 does for new paths; take the first Session lock (§5.1);
  wait on a removal guard (§6.9); then apply §6.5. A refusal after the lock releases it before exit
  2.

#### 6.5 What `--worktree <name>` finds

Checked in order:

1. `<folder>/<name>` exists and is a worktree of this repository: reopen it as it is, whatever
   branch it has checked out, with no new branch, no reset and no copy.
2. It exists but is not a worktree of this repository: refuse, exit 2.
3. No folder, but branch `coding-agent/<name>` exists: recreate the Worktree on that branch, with no
   new branch and no base. A registered worktree whose folder was deleted by hand is pruned first,
   since git otherwise refuses it as "a missing but already registered worktree". If git reports the
   branch "already used by worktree at <path>", as under another `CODING_AGENT_HOME`, refuse with
   exit 2 and that path.
4. Neither: create the Worktree and `coding-agent/<name>` from the base (§6.2).

- Two terminals creating one name at once both reach case 4, and one `git worktree add` wins. The
  loser applies §6.5 once more, reopens the winner's Worktree through case 1, and gets §5.8's
  notice. A loser with a generated name generates another instead.
- A Worktree is never moved or renamed while in use.

#### 6.6 The Session's Repository Root

- The Session's Repository Root is the given Repository Root's path relative to the starting
  checkout's top level, taken inside the Worktree: `--repo-root packages/ai --worktree` gives
  `<worktree>/packages/ai`. That keeps the Path Jail the person chose.
- If that folder does not exist in the Worktree, because it was untracked or ignored in the starting
  checkout, Coding Agent exits 2. In case 4 it first removes the new Worktree and its branch, in
  case 3 it removes the recreated Worktree and keeps the branch, and in case 1 it touches nothing.
- Started inside a linked worktree, whether Coding Agent's or the person's, the new Worktree belongs
  to the same repository: the same `<folder>`, and that checkout's HEAD as the base.
- The Repository Root never changes within a process, so a new Session or a resume from the TUI
  stays in the Worktree.
- A worktree the person made with `git worktree add` is a plain Repository Root, which Coding Agent
  neither reopens nor removes.

#### 6.7 Files copied from `.worktreeinclude`

- `.worktreeinclude`, in gitignore syntax, is read from the starting checkout's top level, also when
  Coding Agent starts in a subfolder. It needs no settings file.
- Git does the matching: `git ls-files --others --ignored --exclude-from=.worktreeinclude`, keeping
  only the files `git check-ignore` confirms the repository ignores. An unanchored `*.env` also
  matches inside ignored folders such as `node_modules/`, so `/.env` anchors it. The walk enters
  ignored folders, which costs time on big trees.
- The Worktree must ignore each copy too: after the copy, `git check-ignore` runs in the Worktree,
  and a copy it does not ignore is removed and reported as a failure, "the Worktree does not ignore
  it". A `.gitignore` rule that is not committed is not in the Worktree, and without this check a
  copied `.env` would be staged by `git add -A` there. If this check fails, every copy is removed.
- Files are copied once, after §6.6's check, when the Worktree is created or recreated (cases 3 and
  4), never on reopen, so a file deleted in the Worktree stays deleted.
- A signal during the copy stops it and undoes the Worktree, because a kept Worktree is reopened
  next time with no copy. Another start can reopen the Worktree meanwhile, so the undo is §6.8's
  cleanup under §6.9's removal guard, for a created and a recreated Worktree alike: the Worktree
  and `coding-agent/<name>` both stay when anything in them would be lost, or when another Coding
  Agent holds a Session lock in the Worktree. A recreated Worktree's branch with no commit of its
  own is deleted with it.
- A source or destination path with a symbolic link in it is skipped, as the Path Jail would. An
  existing destination is skipped (`COPYFILE_EXCL`), so nothing is overwritten. Permission bits are
  kept, so a `0600` `.env` stays `0600`. There is no size or count cap: a listed folder is copied
  whole.
- A failed copy does not stop the start; the creation notice gives the count and the first failure.
- Copying `.env` adds no exposure, since `read` can already read it in the main checkout. Nothing
  else is set up: dependencies come from `bun install` under Approval, and a symlinked
  `node_modules` would be rejected by the Path Jail.

#### 6.8 Cleanup at exit

- Cleanup runs only after Quit in a process started with `--worktree` (§9.8), once the last Session
  line is written and before the Session lock is released. A signal, a crash or a failed removal
  keeps the Worktree.
- Coding Agent removes the Worktree with `git worktree remove`, never `rm -rf`, and deletes
  `coding-agent/<name>`, only when nothing would be lost:
  - `git status --porcelain` is empty: no changes to tracked files and no untracked files;
  - every commit on HEAD and on `coding-agent/<name>` is also on another branch, a tag or a
    remote-tracking branch, so
    `git rev-list --count <ref> --not --exclude=coding-agent/<name> --branches --tags --remotes` is
    0 for both (an `--exclude` before `--branches` omits `refs/heads/`);
  - no other Coding Agent holds a Session lock whose `repoRoot` is the Worktree or inside it (§6.9).
- Otherwise the Worktree and its branch both stay, with no prompt, for given and generated names
  alike. Coding Agent never deletes any other branch, even one checked out in the Worktree.
  Gitignored files, such as a copied `.env` or `node_modules`, go with a removed Worktree:
  `git worktree remove` deletes them without `--force`.
- After the TUI closes, Coding Agent prints "Worktree <name> removed: nothing in it would be lost",
  or "Worktree kept at <path> (branch coding-agent/<name>): <reason>. Resume: coding-agent
  --worktree <name> --continue". The reason is the first found: uncommitted changes, untracked
  files, commits on no other branch, another Coding Agent in it, or the removal error.
- Cleanup never changes the exit code.

#### 6.9 Removal guard

- The remover creates `<folder>/<name>.removing` with `wx`, holding §5.2's owner record. It then
  reads every `*.lock` under `sessions/`, because a Repository Root can be a subfolder of the
  Worktree whose sessions folder it cannot name in advance, and keeps the held ones whose `repoRoot`
  is the Worktree or inside it, minus its own `instanceId`. With none left, it removes the Worktree,
  then deletes the guard.
- Every opener whose Repository Root lies under `<CODING_AGENT_HOME>/worktrees/` takes its Session
  lock before it looks for the guard, whose path it derives from its own. While the guard's owner is
  alive by §5.3, the opener checks again every 50 ms with no time limit, since removing a large
  ignored folder takes seconds, and after 1 s prints once to stderr "Waiting for Coding Agent PID
  4242 to finish removing worktree <name>". A `--worktree` opener then applies §6.5 again, so case 3
  or 4 recreates what was removed; any other opener finds its root gone (§6.10).
- A guard judged stale by §5.3 is deleted.
- Either the remover sees the opener's lock and keeps the Worktree, or the opener sees the guard and
  waits.

#### 6.10 Listing and resume

- A Worktree is its own Repository Root, with its own sessions folder, and §5.8 compares it like any
  root. The main checkout's list never shows a Worktree's Sessions.
- While the Worktree exists, its Sessions are resumed with `--worktree <name>` plus `--continue`,
  `--resume` or `--session <id>`, which read that Worktree's own list, or by starting Coding Agent
  inside the Worktree.
- `--worktree` with no name plus a Session flag is a usage error. `--worktree <name>` plus a Session
  flag in §6.5's case 4 exits 2: "No worktree <name> to resume: its folder and branch are gone". It
  does not create a fresh Worktree to continue an old conversation in.
- Resuming any Session whose header `repoRoot` no longer exists exits 2 and names the path. When the
  path lies under `<CODING_AGENT_HOME>/worktrees/`, the message adds "If branch coding-agent/<name>
  still exists, run coding-agent --worktree <name> --session <id> in its repository". The branch is
  not checked, since `<folder>` holds a hash Coding Agent cannot map back to a repository.
- A new Worktree at a reused path lists that path's earlier Sessions. A second terminal on the same
  name is allowed and gets §5.8's notice.

#### 6.11 Notices

All are Session notices, shown once at startup in a process started with `--worktree`, and not
stored:

- Created: "Worktree bold-oak-a3f2 at <path>, branch coding-agent/bold-oak-a3f2 from abc1234". When
  the starting checkout is dirty it adds "uncommitted changes in <path> are not in it". When
  `.worktreeinclude` copied files or failed, it adds the count and the first failure: "Copied 2
  files from .worktreeinclude; could not copy config/local.json: permission denied".
- Recreated: "Worktree <name> recreated at <path> from branch coding-agent/<name> (def5678)", plus
  the copy line.
- Reopened: "Worktree <name> reopened at <path> (branch <branch>)".

The system prompt does not mention the Worktree, its branch or the main checkout. Its
working-directory line already names the Worktree, and naming the main checkout would invite the
model to go there.

#### 6.12 Git commands

Every git command Coding Agent starts for a Worktree runs with the environment that Tools'
`createChildEnvironmentBuilder` builds, without the provider credentials, because
`git worktree add` runs the repository's `post-checkout` hook (ADR 0001 §7).

#### 6.13 Accepted limits

- A crash or a signal leaves its Worktree, and there is no sweep; `git worktree list` shows them.
  The exception is a signal during the `.worktreeinclude` copy, which undoes the Worktree as §6.7
  describes. A
  crash during `git worktree remove` can leave a partly removed Worktree, which §6.5 then reopens;
  since only clean Worktrees are removed, `git restore .` or `git worktree remove --force` recovers.
- An editor or shell the person has open in a removed Worktree is not detected.
- Coding Agents with different `CODING_AGENT_HOME`s do not see each other's Worktrees, and a branch
  checked out under one makes §6.5 refuse under the other.
- Git only.
- On Windows a Worktree root can reach about 130 characters plus the user name below the drive
  before the repository's own paths. Only names near 40 characters in deep trees come close to
  `MAX_PATH`.

### 7. Session Controller

**Amendment (CDA-638).** A dedicated Action replaces the whole Scoped Models list, since
`settings.update` takes single values. It shares that Action's refusals and, like `model.cycle`,
is unavailable in RPC mode.

#### 7.1 Controller and clients

- Coding Agent's Session Controller owns the current Session, its Prompt Queue and its active Agent
  Run, and carries out the Actions with every condition on them and every refusal. Its API is
  neutral to any interface: its state and its Actions, with no modes, cursor or keys.
- A client drives it. In stage 1 the only client is the Full-screen TUI, through a TUI adapter in
  Coding Agent that projects the controller's updates into `TuiModel` and passes Actions through.
- `tui` owns the interaction: modes, the selected row, the key table, hints, and asking for
  confirmation from the facts the controller gives. The controller checks every condition again, so
  another client can attach later without changing it.
- The controller's state, Actions and replies are JSON only: times are epoch ms and no functions are
  passed.
- `interactive.ts` is rewritten around the controller.

#### 7.2 State and updates

```typescript
interface ControllerState {
  session: {
    id: string;
    name: string;
    root: string; // the absolute Repository Root
    gitBranch: string | null; // ADR 0017 §5
    // §9.5. Amendment (CDA-516): left out while no model is selected.
    model?: { provider: string; id: string; reasoning?: boolean };
    virtual?: true; // Amendment (CDA-389)
    lastRun?: NonNullable<ControllerState["run"]>["selection"]; // Amendment (CDA-389)
    subscriptionCost?: "sub" | "part sub"; // Amendment (CDA-389)
    modelSelectionRevision?: number; // Amendment (CDA-383)
    thinkingLevel?: ThinkingLevel | null; // requested for the next Agent Run
    thinkingLevels?: readonly ThinkingLevel[]; // Amendment (CDA-383): declared choices
    // Amendment (CDA-387): left out while no Scoped Model is listed; `position` is null outside.
    scope?: { position: number | null; usable: number; skipped: number };
    autoCompactEnabled?: boolean;
    cacheHitRate?: number; // percentage for the latest Model Turn
    usage?: SessionUsage;
    context?: { tokens: number; window?: number; estimated: boolean }; // §12
  };
  // From the run's start until it settles.
  run?: {
    id: string; modelTurn: number; maxModelTurns: number;
    virtualSelection?: NonNullable<ControllerState["run"]>["selection"]; // Amendment (CDA-389)
    selection: { model: NonNullable<ControllerState["session"]["model"]>; thinkingLevel?: ThinkingLevel };
  }; // Amendment (CDA-383): effective selection fixed at open
  // From the start of a Manual Compaction until its `compaction` entry is published (§12).
  compaction?: { id: string; startedAt: number }; // startedAt in epoch ms
  // Amendment (CDA-388): while a Virtual Model picks the model of an accepted Coding Task.
  routing?: { submissionId: string };
  queue: {
    items: { id: string; kind: "steer" | "followUp"; text: string }[]; // Steers, then Follow-ups
    editing?: string; // the item locked for an edit
    waiting?: "failed" | "cancelled" | "limit"; // why Follow-ups do not start
  };
  // Extension UI JSON state (ADR 0011 §5.5); omitted or empty when no extensions are loaded.
  pendingDialogs?: readonly PendingExtensionDialog[];
  statuses?: readonly ExtensionStatusEntry[];
  widgets?: readonly ExtensionWidgetEntry[];
  workingMessage?: string;
}

type ControllerUpdate =
  | { type: "opened"; log: SessionLogEntry[]; state: ControllerState }
  | { type: "appended"; entry: SessionLogEntry }
  | { type: "state"; state: ControllerState };
```

- The `SessionController` has `state()` and `subscribe(listener)`. `subscribe` sends an `opened`
  with the current log and state at once, then every later update, so a client that attaches at any
  time can redraw. A new or resumed Session sends another `opened`.
- A `SessionLogEntry` is a Run Event, deltas and progress included; an `interrupted`, `reasoning` or
  `compaction` record (§4.2); or a Session notice `{ id, text }`. Deltas and progress are published
  but never written to the Session file.
- `maxModelTurns` comes from the Run Limits the run was opened with, since `run_started` carries
  only the task.
- The adapter redraws on `opened` from an empty `TuiModel`, projects each `appended` entry with
  `projectSessionLogEntry` (ADR 0004 §10), and maps each `state` onto `TuiModel`'s `session`, `run`,
  `queue`, `pendingDialogs`, `statuses`, `widgets`, and `workingMessage`.
  [ADR 0011](./0011-extensions-api.md) §5 defines the Extension UI state.
  `compaction` maps onto `TuiModel.compaction`, `routing` onto `TuiModel.routing`
  (**Amendment (CDA-388)**), and
  `context` onto `TuiModel.session.context`.
- Session notices belong to the Session's history and show as rows of the Session view, as text the
  controller writes:

| When | Text |
| --- | --- |
| a resumed Session's last run was cut off (§4.8) | The last Coding Task was cut off when Coding Agent stopped unexpectedly. Its unfinished Tool Calls are closed as not completed. |
| the system prompt is rebuilt on resume (§4.7) | System prompt rebuilt: Coding Agent changed from 0.3.0 (abc1234) to 0.4.0 (def5678). The other reasons read "the tools changed" and "the Session file had none". |
| another Coding Agent runs on the same Repository Root (§5.8) | Another Coding Agent is running in ~/shop (PID 4242, Session "fix login redirect"). |
| the Session lock cannot be written (§5.9) | Sessions are not saved: <error> |
| a Session file write fails or a run's event stream ends early (§4.5) | This Session is no longer saved: <error> |
| a Worktree is created, recreated or reopened (§6.11) | the texts of §6.11 |
| a run settles `CANCELLATION_TIMEOUT` (§3.5) | A tool did not stop when the Coding Task was cancelled and may still be changing the repository. |
| a Follow-up the controller opened could not start (§3.3) | The next Follow-up could not start: <message>. It is back at the head of the queue. |
| Ctrl+R picks a Session whose model is missing or fails the checks (§9.5) | Kept anthropic/claude-x: the resumed Session has no model. With a failed check it names the reason. |
| **Amendment (CDA-516).** a start or Ctrl+R leaves the Session with no model because a check failed, or Ctrl+R picks a Session that has none while no model is selected (§9.5) | No model is selected: openrouter/openai/gpt-4o-mini, the model of Session "fix login redirect", has no credential: set OPENROUTER_API_KEY. |
| repository-local Extensions are skipped by `ExtensionTrustGate` (ADR 0011 §2.6) | Lists the skipped extensions under `<repoRoot>/.coding-agent/extensions/` and how to opt in (`--trust-repo-extensions` or explicit `--extension <path>`). |
| an Extension's `run_event` observer queue overflows advisory events (ADR 0011 §4.2) | At most once per Agent Run, names the lagging Extension id. |
| a resumed Session file holds `extension_entry` records whose owning Extension is not loaded (ADR 0011 §6.3) | Lists the unloaded Extension ids whose entries were preserved untouched in the Session file. |
| an Extension Shortcut default key conflicts with a built-in binding (ADR 0011 §5.4) | Names the conflicting `ext.<extension>.<name>` command and notes that the built-in binding won. |
| the thrash guard stops Automatic Compaction, at most once per Agent Run ([ADR 0013](./0013-context-compaction.md) §6) | Automatic compaction stopped for the rest of this Coding Task: two compactions in a row did not free enough of the Context Window. |

Only the crash and rebuild notices come back after a resume (§4.9).

**Amendment (CDA-580).** A notice whose text names a Slash Command or a flag of the TUI, such as
"run /trust or pass --trust-project", carries a stable `code`, so that another Client can drop or
reword it ([ADR 0025](./0025-rpc-mode.md) §6). The text stays as the TUI shows it. The codes are in
`packages/coding-agent/src/notice-codes.ts`. The label of a Model Provider in `model.list` carries
`code` and a model's refusal `refusalCode` in the same way.

#### 7.3 Actions and replies

- Every Action returns a reply, `{ ok: true, ... }` or `{ ok: false, reason }`: synchronously for
  `queue.*` and `app.quit`, and through a Promise for `session.*`, `run.*`, `model.*`, and `thinking.set`
  (**Amendment (CDA-378)**).
  State changes still
  arrive as updates; a reply only answers its Action.
- A reason is a code, with data where needed, and the client words it.
- **Amendment (CDA-580).** A refusal also carries `message`, a sentence for a person that names no
  key and no Slash Command, beside the typed reason: `{ ok: false, reason, message }`
  ([ADR 0025](./0025-rpc-mode.md) §6). A Client without its own words shows it. The TUI keeps its
  own words. A detail of the reason that names a key or a Slash Command is left out of the sentence.
  While no model is selected, the sentence names the environment variables of the Model Providers.
- After `app.quit` or a signal, every Action is refused with `stopping`. `not_queued` is an id that
  was deleted, dequeued, discarded or never issued.

| Action | Args | Reply | `ok` carries | Refusals |
| --- | --- | --- | --- | --- |
| `model.list` (**Amendment (CDA-379)**, **Amendment (CDA-387)**) | none | Promise | `models`, `providers`, `problems`, `scopedEntries`, `scopeFile` | `failed {message}` |
| `model.select` (**Amendment (CDA-375)**, **Amendment (CDA-379)**) | `provider`, exact model `id` | Promise | nothing | `no_credential {message}`, `not_found {message}`, `blocked {message}`, `compacting`, `failed {message}` |
| `model.cycle` (**Amendment (CDA-387)**) | `direction` (`next` or `previous`) | Promise | nothing | `no_scoped_models`, `no_other_scoped_model`, and those of `model.select` |
| `thinking.set` (**Amendment (CDA-378)**, **Amendment (CDA-383)**) | `level` (a Thinking Level or `null` for provider default), optional `expectedSelectionRevision` | Promise | nothing | `unsupported {message}`, `compacting`, `stale`, `stopping`, `failed {message}` |
| `session.submit` | `text`, `kind` | Promise | `runId`, `itemId`, or `handled: true` | `empty_text`, `compacting`, `no_model` (**Amendment (CDA-516)**), `failed {message}` |
| `session.new` | `discard` | Promise | `sessionId` | `run_active`, `compacting`, `follow_ups_waiting {count}`, `failed {message}` |
| `session.list` | none | Promise | `root`, `sessions` | `failed {message}` |
| `session.resume` | `sessionId`, `discard` | Promise | nothing | `run_active`, `compacting`, `follow_ups_waiting {count}`, `current`, `held {pid?, hostname?}`, `damaged`, `newer`, `not_found`, `failed {message}` |
| `run.cancel` (**Amendment (CDA-578)**) | `runId?` | Promise | nothing | `settled`, `failed {message}` |
| `run.resolveApproval` | `runId`, `approvalId`, `decision`, `reason?` | Promise | nothing | `settled`, `failed {message}` |
| `session.compact` | `focus?` | Promise | `compactionId` | `stopping`, `failed {message}`, `run_active`, `compacting`, `focus_too_long {limit}`, `no_model` (**Amendment (CDA-516)**), `nothing_to_compact` |
| `compaction.cancel` | `compactionId` | Promise | nothing | `settled`, `stopping` |
| `queue.sendNow` | `itemId` | sync | nothing | `already_taken`, `already_started`, `not_queued`, `not_follow_up`, `editing`, `compacting` |
| `queue.edit` | `itemId` | sync | nothing | `already_taken`, `already_started`, `not_queued`, `editing` |
| `queue.editEnd` | `itemId`, `text?` | sync | nothing | `not_editing`, `empty_text` |
| `queue.delete` | `itemId` | sync | nothing | `already_taken`, `already_started`, `not_queued` |
| `queue.dequeue` | none | sync | `texts`, Steers then Follow-ups | `editing` |
| `extensions.reload` | none | Promise | `loaded`, `failed`, `skipped` ([ADR 0011](./0011-extensions-api.md) §2.7) | `run_active`, `routing_active` (**Amendment (CDA-388)**), `compacting`, `stopping`, `failed {message}` |
| `dialog.resolve` | `dialogId`, `value` (`confirm`: `boolean \| null`; `select`/`input`/`editor`: `string \| null`) | Promise | nothing ([ADR 0011](./0011-extensions-api.md) §5.5) | `settled`, `stopping`, `failed {message}` (includes type mismatch for `kind`) |
| `login.resolve` (**Amendment (CDA-377)**) | `loginId`, `value` (a selection, an API key, a pasted code or redirect URL, or `null` to cancel) | Promise | nothing | `settled`, `stopping` |
| `app.quit` | `discard` | sync | nothing | `run_active`, `compacting`, `follow_ups_waiting {count}` |

- **Amendment (CDA-383).** `thinking.set` rechecks the current selection and the level it
  supports. It refuses an obsolete model selection revision, a Session switch, or Extension Reload
  with `stale`. The controller issues the revision independently of the redacted model reference
  exposed to clients. The Action may succeed during an Agent Run and changes the request for the next
  Agent Run. An active Agent Run keeps its effective Thinking Level. A successful change leaves the
  Settings File alone and becomes part of Session history through subsequent Model Turns (§4.11).
- `session.submit`'s `kind`, `"steer"` or `"followUp"`, says what the text becomes during a run.
  With no run active, either kind opens a run at once (§3.8). A failed open is refused with `failed`
  and adds no Session notice.
- **Amendment (CDA-516).** While no model is selected, `session.submit` refuses a Coding Task and
  `session.compact` refuses with `no_model`, before the controller writes any record of the Coding
  Task or the Manual Compaction. An `input` hook runs before that refusal, so an entry it appends is
  still kept (ADR 0011 §6.3). Slash Commands that start no Coding Task still run. `thinking.set` and
  the Extension Actions that start a Coding Task refuse with `failed` and the same reason.
- `run.cancel` names its Agent Run (§3.9). It is refused with `failed` only when the cancel cannot
  be dispatched or the Agent Run refuses it for a reason other than having settled. The reply is
  the only report, and no Session notice repeats it (CDA-184). `run.resolveApproval` mirrors ADR
  0002's `resolve_approval`.
- **Amendment (CDA-377).** `/login` and `/logout` reply `handled: true` as soon as the provider is
  checked. What they ask is `loginDialog` in the state, answered by `login.resolve`, and a Session
  notice says how they ended unless the person cancelled before a code was sent. The dialog closes
  when a save starts, because a save cannot be cancelled. Until the command ends
  `session.submit` and `queue.sendNow` are refused with `signing_in`, and `session.new`,
  `session.resume`, `extensions.reload`, `session.compact`, `model.select`, `thinking.set` and the
  Extension Actions that start or change something with `failed`. A waiting Follow-up starts
  afterwards. `app.quit` and a signal cancel the sign-in.
- **Amendment (CDA-388).** While a Virtual Model picks a model ([ADR 0011](./0011-extensions-api.md)
  §7.2), the accepted Coding Task has started and no other one can. This lasts until its Agent Run
  is open, or until it is recorded as not started and its Follow-ups are back in the queue.
  - `run.cancel` without a run id ends the routing. The reply does not wait for that end. The cancel
    is final, whatever `route` returns afterwards. The Coding Task is refused with `failed`, and
    the TUI puts its text back in the Prompt. A Follow-up goes back to wait as after a cancelled
    run.
  - `session.new` and `session.resume` cancel the routing, wait for its records, and only then take
    the lock of the other Session. When that Session cannot be opened, the current one stays open
    and the routing stays cancelled. Resuming the current Session is refused with `current` and
    cancels nothing. A Coding Task that starts routing while the other lock is taken goes on, and
    the switch is refused with `failed`, as with an Agent Run that starts then.
  - `extensions.reload`, and so `/reload`, is refused with `routing_active`. The person cancels
    first.
  - The other Actions that would change the Session are refused with `failed`.
  - The top border shows `⠋ picking a model`, and the cancel keys of §8.6 send `run.cancel` without
    a run id. When `/quit` has just asked about waiting Follow-ups, the next press quits instead.

#### 7.4 Discarding waiting Follow-ups

- `session.new`, `session.resume` and `app.quit` take `discard: number`, `0` when nothing waits.
  When Follow-ups wait and `discard` differs from their count, the controller refuses with
  `follow_ups_waiting {count}`. Every client must therefore confirm, and a stale count never
  discards more than the person agreed to.
- **Amendment (CDA-388).** For `session.new` and `session.resume` the count includes the Follow-ups
  that a Virtual Model is picking a model for, because the cancel puts them back in the queue.
- `app.quit` is refused with `run_active` while a run is active, as a guard against a client out of
  step: to quit during a run, cancel first. A signal still ends the process at once with 130.

#### 7.5 The edit lock

- `queue.edit {itemId}` locks the item. `queue.editEnd {itemId, text?}` unlocks it, saving `text`
  when given and keeping the old text when not.
- Saving empty text is refused with `empty_text`, and the lock stays. One item is locked at a time:
  another `queue.edit` is refused with `editing`, and so are `queue.sendNow` and `queue.dequeue`
  while an item is locked. `queue.delete` on the locked item ends the edit.
- Ending the edit of the head Follow-up after a success opens its run (§3.6).

#### 7.6 Session list

- Opening and closing the Session picker is the client's. `session.list` reads the Session files and
  locks when called (§4.12, §5.7) and returns `{ root, sessions }`, newest first.
- An entry, a `SessionListEntry`, is `{ id, name?, lastActivity, codingTasks?, model?, status }`:
  `lastActivity` in epoch ms, `codingTasks` absent for a damaged file, `name` absent for a newer
  one, and `model` absent for a Session with no Model Turn.
- `status` is an object whose `kind` is the first that applies of: `current`; `damaged` or `newer`;
  `openElsewhere {pid?, hostname?}`, with `hostname` only for another host; `interrupted`; `free`. A
  Session another live process holds often looks cut off too, so open elsewhere wins.
- `session.resume` refuses with a reason, `held` included when another terminal won the lock, and
  the TUI then dims that row.

#### 7.7 Startup

- The controller is created with what to open first: `{ open: "new" }` or
  `{ open: "resume", sessionId }`. Creation runs the same path as `session.resume`, with the same
  refusal codes (`held`, `damaged`, `newer`, `not_found`, `failed`), and the command line words each
  as an exit 2 message before the TUI draws (§9).
- `--continue` picks its id with the listing function. `--resume` is `{ open: "new" }` plus a TUI
  that starts in picker mode.
- `coding-agent sessions` calls the listing function directly, with no controller and no lock.

### 8. Terminal UI

The prototype on branch `prototype/cda-144-queue-strip-and-picker` (variant D in
`packages/tui/prototype-cda-144/`, with `snapshots.txt`) shows the frame, the Queue strip, the queue
selection mode and the Session picker. It is throwaway code, to be rewritten rather than promoted.

#### 8.1 The `tui` surface

```typescript
export function renderTui(props: {
  model: TuiModel;
  handlers: TuiHandlers;
  keySet?: "standard" | "windows";
  hints?: "symbols" | "words";
}): TuiHandle;

export type TuiHandlers = {
  onAction<K extends keyof TuiActions>(id: K, args: TuiActions[K]["args"]): TuiActions[K]["reply"];
};

export interface TuiModel {
  // Was transcript of TranscriptEntry; the outcome status gains "interrupted".
  sessionView: readonly SessionViewEntry[];
  pendingApproval?: PendingApproval;
  session: {
    id: string;
    name: string;
    root: string;
    gitBranch: string | null;
    // §7.2. Amendment (CDA-516): left out while no model is selected.
    model?: { provider: string; id: string; reasoning?: boolean };
    virtual?: true; // Amendment (CDA-389)
    lastRun?: NonNullable<TuiModel["run"]>["selection"]; // Amendment (CDA-389)
    subscriptionCost?: "sub" | "part sub"; // Amendment (CDA-389)
    modelSelectionRevision?: number; // Amendment (CDA-383)
    thinkingLevel?: "off" | "low" | "medium" | "high" | "max" | null; // Amendment (CDA-383)
    thinkingLevels?: readonly ("off" | "low" | "medium" | "high" | "max")[]; // Amendment (CDA-383)
    scope?: { position: number | null; usable: number; skipped: number }; // Amendment (CDA-387)
    autoCompactEnabled?: boolean;
    cacheHitRate?: number;
    usage?: SessionUsage;
    context?: { tokens: number; window?: number; estimated: boolean }; // §7.2
  };
  run?: {
    id: string; modelTurn: number; maxModelTurns: number;
    virtualSelection?: NonNullable<TuiModel["run"]>["selection"]; // Amendment (CDA-389)
    selection?: {
      model: NonNullable<TuiModel["session"]["model"]>;
      thinkingLevel?: "off" | "low" | "medium" | "high" | "max";
    }; // Amendment (CDA-379), Amendment (CDA-383)
  };
  compaction?: { id: string; startedAt: number }; // §7.2
  routing?: { submissionId: string }; // §7.2, Amendment (CDA-388)
  queue: {
    items: readonly QueuedItem[];
    editing?: string;
    waiting?: "failed" | "cancelled" | "limit";
  };
  pendingDialogs?: readonly PendingExtensionDialog[];
  statuses?: readonly ExtensionStatusEntry[];
  widgets?: readonly ExtensionWidgetEntry[];
  workingMessage?: string;
}
```

- One handler replaces three: `onSubmit`, `onCancel` and `onApproval` give way to `session.submit`,
  `run.cancel` and `run.resolveApproval`.
- `TuiActions` is `tui`'s own mirror of the controller's Actions (their ids, args and replies) and
  its fifth public name. `tui` still imports nothing (ADR 0004 §1). A type-level test in
  `coding-agent` checks that the controller's Actions are assignable to it, as `tui` already mirrors
  ADR 0002's statuses. A shared types package waits for a remote client.
- `session`, `run` and `queue` mirror `ControllerState`. `TuiModel` has no field for the
  bottom-border notice, which the TUI words itself.
- The TUI formats the root (`~/shop`), the run state, `lastActivity`, the badges, the counts and the
  words of every reason.
- `keySet` and `hints` default to what `tui` detects: the Windows set on `win32` or under WSL
  (`WSL_DISTRO_NAME` or `WSL_INTEROP` set), symbols on macOS and words elsewhere. Tests pass them.

- **Amendment (CDA-387).** `TuiActions` mirrors `model.cycle {direction}`
  and the whole-list edit Action (§7, CDA-638). In `model.list`, each of the
  ordered `scopedEntries` has its own redacted text, its position in the effective list, its Thinking Level or
  `null` to carry the current one, the model it names or `null`, and `skipped`, the code and words of
  why the cycle skips it, or `null`. The list identifies the source (Settings File or `--models`), and
  each model's `scoped` is the position of the first entry that names it, or `null`. The TUI resolves
  and removes nothing itself.
- **Amendment (CDA-379).** `TuiActions` mirrors `model.list {}` and
  `model.select {provider, id}`. The selector pulls the local Provider Directory snapshot each
  time it opens. The JSON projection carries physical model identity, name, availability, blocked
  state and refusal text, Context Window, Output Limit, declared Thinking Levels, Model Cost,
  current and configured default markers, provider Credential Status labels, and startup problems.
  Unknown metadata is `null`. Coding Agent words the labels and reasons and redacts the projection.
  Listing performs no network request or Key Command. Selecting rechecks the exact identity and
  availability in the Session Controller. Ready, keyless, and failing providers are selectable
  when their configuration is usable. A deliberate selection keeps CDA-375's persistence rules
  and may succeed during an Agent Run. A refusal keeps the selection. The list has no pushed slot
  on `TuiModel`.
- **Amendment (CDA-383).** `TuiActions` mirrors `thinking.set` (§7.3). The Session projection
  carries the pending requested Thinking Level (`null` for default) and the selected model's
  declared choices in order. The Agent Run projection keeps its own effective Thinking Level
  in its selection from the moment it opens. The TUI uses that state without reading the
  Settings File or rechecking model capabilities itself.
- **Amendment (CDA-389).** The Model selector includes each effective Virtual Model registration.
  Its section and detail say `virtual`. The detail gives the full reference. The row has no
  physical provider status and carries null limits, declared levels and Model Cost. Listing and
  inspecting a Virtual Model never call its router.

#### 8.2 Frame

- A Frame surrounds the whole screen. The top border shows the Repository Root, live Git branch
  and Session name on the left, as in `~/shop (main) · Fix login` (ADR 0017 §4 and §5). The branch
  is omitted outside Git and the separator and name are omitted for an unnamed Session. The
  right side shows the run state: a spinner with `running · turn 2/4` during a run, an amber
  `! waiting` while Follow-ups wait (§3.3), and a green `● idle` otherwise.
  **Amendment (CDA-641).** See [ADR 0017](./0017-keybindings-and-status.md) §4 for the full list
  of top-border run states, including Manual Compaction, Virtual Model routing, and running
  Extension Commands (CDA-627); `● idle` is no longer shown for every other case.
- Inside, top to bottom: the Session view (or Session picker, §8.5), Session separator, any
  Extension Widgets, Queue strip, Prompt separator (while the Queue strip or widgets show),
  Prompt, the model rows, conditional Extension Status row, and Footer
  (**Amendment (CDA-379)**). On short terminals the widgets drop
  before the Extension Status row. The status row normally needs at least one Session view row.
  The Footer drops only after the Session view has no rows and before the Prompt separator or Queue
  strip gives up space. An Approval takes model rows first, then the Extension Status row, when it
  needs those rows to show the summary and Allow. When autocomplete opens with a visible Extension
  Status row, the status gives way before the last Session view row, and the Prompt and Footer move down one row if
  the status is dropped (ADR 0014 §5.5).
- Decision D5 of CDA-413 places the Stage 2 scope row (CDA-387) between the Prompt and Footer.
  The scope row gives up its space before the Extension Status row.
- **Amendment (CDA-387).** The scope row reads `scope <position>/<usable> (<n> skipped)`, or
  `scope outside` when the selection is no usable Scoped Model. The position counts usable entries
  only, and the skipped count shows when it is not 0. The row is left out while no Scoped Model is
  listed. In the Prompt context its right side names the keys of the cycle and of the Scoped Models
  list. A narrow terminal drops these labels, last one first, before the row's own text. On a short
  terminal, and for an Approval, the row goes before the model rows, which stay when its row alone
  makes room for the summary and Allow. It also goes when a full-height list would have fewer than
  three rows, the fewest in which the Model selector selects.
- **Amendment (CDA-379).** Layout B places the physical model below the Prompt. `Selected:`
  shows the Session's selection while idle. `Now:` shows the active Agent Run's physical model
  and effective Thinking Level from its own immutable selection, captured at open. `Next:` shows
  what would be used by the next Agent Run when its model or level differs. A model change writes
  a Session notice naming the Selected model or, during a run, both the next and current models.
  The top border keeps the Repository Root, branch, Session name and run state.
- **Amendment (CDA-383).** The same layout distinguishes level changes on a single model.
  The rows align the Thinking Level on the right, with `default` for omission. The idle notice reads
  `Model: <ref> · thinking <level>`. During a run it reads
  `Next Agent Run uses <ref> · thinking <level>. This run keeps <ref> · <level>.`
  When a model switch adjusts a carried level, the notice adds `Adjusted <from> → <to>.`
- **Amendment (CDA-389).** For a Virtual Model, `Now: router/auto → provider/id` shows the
  physical model and effective Thinking Level. Compare the pending selection with the original
  Virtual Model and requested level captured at open to decide whether to show `Next:`.
  After settlement, show the route and effective level as `Last run:` below `Selected:` until
  the selection changes. A change during the run also invalidates that row. Switching Sessions
  clears it. Resume restores spending independently of this live display.
- **Amendment (CDA-516).** While no model is selected, one amber row takes the place of `Selected:`:
  `No model selected · /login to sign in, /model to choose`. `Ctrl+T` and `Shift+Tab` give the
  reason in the bottom border instead of changing the Thinking Level.
- **Amendment (CDA-379).** The Footer's main row shows Session Usage and occupies the last
  interior row. It shows `↑ ↓ R W CH% $` and Context Tokens.
  **Amendment (CDA-389, CDA-636).** Fold Model Turns, Automatic and Manual Compactions, Cache Warming
  refreshes, routing calls and Advisor Reviews (§12, CDA-636) once each, live and on Resume. Use the physical request's Turn
  Cost. Incomplete routing accounting or any unknown Turn Cost hides the cumulative cost.
  Show `(sub)` when all requests with recorded costs were subscription-backed and `(part sub)`
  when only some were. The optional `subscriptionBacked` on Compaction completions and Cache
  Warming records comes from the summary or replay binding, as it does for Model Turns,
  routing calls and Advisor Reviews. Missing evidence on any costed request suppresses both suffixes. Never infer
  historical status from current credentials.
  Narrow context, drop cache hit rate, then cache writes and reads. If needed, drop context and
  retain cost alone when usage still cannot fit. Truncate remaining text with `…`.
- Context usage shows `<pct>%/<window> (auto)` when Automatic Compaction is enabled. First
  omit `(auto)`, then try percentage with `(auto)`, then percentage alone. Without a Context
  Window use the token count with optional `(auto)`. Keep `~` on estimates and use dim,
  warning (above 70%) or error (above 90%) context text.
- **Extension Dialogs** share the overlay slot over the bottom of the Session view with the
  Approval overlay, rendered one at a time from a single FIFO queue ordered by arrival
  ([ADR 0011](./0011-extensions-api.md) §5.2).
- **Amendment (CDA-377).** The login dialog shares that slot and queue. It lists the providers, or
  shows the sign-in URL and a field for a pasted code. The URL is a terminal link and is shown
  whole; a terminal too small for it says so instead of cutting it. Esc and Ctrl+C cancel. It takes
  keys at once, because the person has just asked for it.
- **Amendment (CDA-426).** After provider selection, the Login dialog offers a method choice
  only when both browser and API-key sign-in are available. Changing the kind of Provider Login
  requires confirmation before entry. The TUI masks the key locally and sends it only through
  `login.resolve`. The receiver trims surrounding whitespace and rejects input shorter than
  eight characters without registering it for redaction. It registers input of eight or more
  characters before checking the literal format or saving the key.
- The bottom border holds the key hints for the current mode or a notice in amber in their
  place. Queue counts such as `2 steer · 2 next` appear on the right when the notice does not
  need the border.
- Session notices are rows of the Session view, in amber.

#### 8.3 Queue strip

- One row per item above the Prompt, Steers first and then Follow-ups, each in queue order. At most
  6 rows show; the rest are counted in an "N more above" or "N more below" row.
- Each row starts with a coloured badge: a violet `STEER` for a Steer, an aqua `NEXT` for a
  Follow-up, and an amber `WAIT` for a Follow-up while Follow-ups wait, under a row that says why:
  the last run failed, was cancelled or hit a Run Limit.
- A row shows the item's first line, dimmed. The selected row expands to its full text,
  word-wrapped, with the badge on the first line and the rest indented under the text.

#### 8.4 Queue selection mode and edit

- Shift+Up from the Prompt selects the item nearest the Prompt. Up and Down move, Down past the last
  item returns to the Prompt, and the Prompt keeps its draft. The mode ends by itself when the queue
  empties.
- Enter sends the selected Follow-up now. On a Steer it changes nothing and says that the Steer
  already goes before the next Model Turn.
- `e` edits the selected item in its row, which keeps its badge and shows `edit` before the text:
  Enter saves, Shift+Enter starts a line, Esc keeps the old text, and saving empty text is refused
  with a notice. `d` deletes the selected item.
- When the run takes the selected Steer, or the selected Follow-up starts, a notice says so.

#### 8.5 Session picker

- The picker fills the frame in place of the Session view and the strip, under the heading "Resume
  a Session in ~/shop · newest first". It lists the current Repository Root's Sessions, one row
  each: a status mark, the Session name, the last activity, the number of Coding Tasks and the
  status in words.
- Marks: a green `●` for this Session, an amber `●` for one open in another terminal (with its PID),
  a red `●` for one whose last run was cut off, `✕` for a damaged or newer one, and `○` for the
  rest. Held, damaged and newer rows are dimmed.
- It opens on the newest Session other than the current one. There is no filter in stage 1.
- Enter on a row marked current, open elsewhere, damaged or newer is refused by the TUI itself, and
  the picker stays open.

#### 8.5a Model selector

**Amendment (CDA-379).** The Model selector fills the Frame in place of the Session view and
Queue strip. The Prompt draft and Session Usage stay in place. Approvals and Extension Dialogs
retain priority in the overlay slot. The selector shows a heading with counts, a search field,
startup problems, a hint for providers missing credentials, column headers, provider sections and
one detail row for the selection. Providers and their model IDs sort in ascending order. Each
section shows one Credential Status label, including the warning for a failing provider. The model
columns are MODEL, NAME, CONTEXT, MAX OUT and THINKING, with current and configured default
markers. Narrow layouts drop THINKING, then MAX OUT, then cut NAME. The detail row shows the full
reference, price per million input and output tokens or unknown cost, and the exact declared levels.

The list starts on the current model if it is shown. Tab switches between Available Models and all
models, keeping the selected row if possible. Search matches every space-separated token as a
case-insensitive substring of the full reference or name and preserves the order. Changing the
query selects the first result. Up, Down, Page Up and Page Down move without wrapping. Loading,
failure, no matches and no Available Model have distinct text.

Enter on the current model closes the selector. An unavailable row gives its reason locally.
Other rows invoke `model.select`. A refusal keeps the mode open and replaces the bottom-border
hints until the next key. Esc leaves the draft and selection as they were. Ctrl+C cancels the
active run or is a Quit press as in the Session picker.

The Built-in Slash Command `/model [reference]` uses the SlashCommandRegistry and Client Action
of ADR 0014. With an exact Available Model reference, it uses the same selection Action. With
no reference or one that cannot be selected, it opens the selector with the supplied text as its
search query. It never writes the Settings File.

**Amendment (CDA-387).** While the search is empty, a `Scoped models` group comes before the
provider sections, in Settings File order. Its heading names the Settings File and the cycle key,
and its rows show the full reference. It keeps a model that cannot be used now, tagged
`no credential` or `blocked` before `default`, also while only Available Models show. The detail
line of a model that cannot be used starts with the full reason. When the group is all there is to
show, `No available models.` and its hint stand under it. An entry that names no listed model or
repeats an earlier one appears only in the Scoped Models list (§8.5c). In its provider section a
Scoped Model carries `★<position>`, its position in the effective list. The selector opens on the current
model in its provider section, and Tab keeps the selected row in its group.

#### 8.5b Thinking Level mode

**Amendment (CDA-383).** The Thinking Level mode fills the Frame in place of the Session view and
Queue strip. It keeps the Prompt draft and the Session Usage row. Approvals, Extension Dialogs,
and the login dialog keep priority in the overlay slot (§8.2). The list starts with `default`,
followed by the selected model's declared Thinking Levels in off-to-max order. Default sends no value and lets the Model
Provider decide. Off explicitly requests reasoning off. A model with no declared levels shows
only default and says so. The list opens on the current level and Up and Down move without wrapping.

Enter uses `thinking.set`. It closes the mode on success. On refusal, the draft, mode and selected
row stay, and the reason replaces the bottom-border hints until the next key. Esc closes without
a change, and Ctrl+C follows the Session picker's cancellation and Quit behavior.

Shift+Tab in the Prompt uses the same Action. It steps from default through the declared levels
other than off, wraps to default and returns directly to default from off. With no declared levels
and default already selected, it gives a notice.

The Built-in Slash Command `/thinking [level|default]` uses the SlashCommandRegistry and Client
Action of ADR 0014. With no argument it opens the mode. With a Thinking Level or `default` it calls
the Action even while an Agent Run is active. The mode and command do not write the Settings File.

**Amendment (CDA-389).** A Virtual Model offers `default`, `off`, `low`, `medium`, `high` and
`max`. The mode explains that the router may override the requested level before the physical
model's carried Thinking Level adjustment.

#### 8.5c Scoped Models list

**Amendment (CDA-387).** The Scoped Models list fills the Frame in place of the Session view and
Queue strip, and keeps the Prompt draft and the Session Usage row. Approvals and dialogs keep
priority in the overlay slot (§8.2). It shows every valid `scopedModels` entry in effective
order: its position in the list, its own text, its Thinking Level or `carry current`, and whether the
cycle uses it. A skipped entry stays, dimmed, with its reason in words: not a known model, names more
than one model, no credential, blocked (configuration), or duplicate. An `Inspect:` line repeats the
selected entry's text, the model it names and the full reason, because a narrow terminal cuts or
drops the columns. A last line counts the usable and skipped entries. On a short terminal the reason
comes before the heading, the counts and the other entries, and so does the text of an empty scope, of
loading and of a failed `model.list`.

Up, Down, Page Up and Page Down move without wrapping. While the terminal is too short for the whole
`Inspect:` text, or for the text shown in place of a list, Page Up and Page Down scroll that text
instead, and Up and Down still move. Ctrl+C follows the Session picker. Empty scope, loading and
a failed `model.list` have distinct text.

**Amendment (CDA-638, CDA-646).** Show the source, current entries in order, then other
Available Models. Filter both groups. Skipped and duplicate entries remain removable. Add one
model at a time by full Model Reference at the end without a level. Keep disabled rows until
close so re-enabling restores the same position, text and level. Save each edit immediately to
the Global Settings File, undoing it and showing the error if saving fails. Concurrent writers
use last write wins. Editing leaves the active Agent Run, selected model and Thinking Level alone.

Explain read-only cases in the list. For a trusted Repository Settings File, edit that file
and `/reload`. For `--models`, the process fixes the list. For malformed Settings File entries,
show their positions and never discard them.

The Built-in Slash Command `/scoped-models` opens the list through a Client Action (ADR 0014), also
during an Agent Run.

#### 8.6 Cancel, Quit and confirmations

- In the queue selection mode, an edit and the Session picker, Esc only leaves the mode, while
  Ctrl+C still cancels the active run. At the Prompt both keys cancel the run shown, with
  `run.cancel {runId}`. The cancel keys no longer work the same in every mode.
- With no run shown, the cancel key is a Quit press in every mode. (**Amendment (CDA-624)**: not
  while a Manual Compaction or an Extension Command runs, which the key cancels. **Amendment
  (CDA-388)**: nor while a Virtual Model picks a model, §7.3.) The first press asks for confirmation, giving the number of waiting Follow-ups: "Quit discards 2 waiting Follow-ups. Press
  again to quit." The second calls `app.quit {discard}`. The request to press again shows in the
  bottom border, no longer in the Session view.
- With nothing waiting, Ctrl+N calls `session.new {discard: 0}` at once, and a notice says the
  previous Session is in the Session picker. With Follow-ups waiting, the first press asks and the
  second sends their count. Enter in the Session picker does the same for `session.resume`.
- Ctrl+N and Ctrl+R are refused with a notice while a run is shown, and the controller refuses
  `session.new` and `session.resume` with `run_active` as well.
- The Prompt is cleared as soon as the person submits. A refused `session.submit` puts the text back
  at the start of the Prompt, ahead of anything typed since, and shows the reason. The texts
  `queue.dequeue` returns are joined with a blank line and put ahead of the draft, in Pi's order.
- A refusal or a confirmation shows in the bottom border and clears at the next key. What the TUI
  sees for itself (the selected item taken or started, Enter on a Steer, a press to repeat) it words
  itself.

#### 8.7 Key table

The key table is data in `tui`, by context, as Pi-style key strings, with a standard and a Windows
set. Each binding is named by an Action id or by a TUI command id: `prompt.submit`,
`prompt.followUp`, `prompt.newLine`, `queue.select`, `picker.open`, `mode.leave`, `run.cancel` or
`notes.toggle`.

| Context | Binding | macOS, Linux | Windows, WSL |
| --- | --- | --- | --- |
| Prompt | `prompt.submit` | enter | enter |
| Prompt | `prompt.followUp` | alt+enter | ctrl+q, alt+enter |
| Prompt, edit | `prompt.newLine` | shift+enter, ctrl+j | shift+enter, ctrl+j |
| Prompt | `queue.select` | shift+up | shift+up |
| Prompt | `queue.dequeue` | alt+up | alt+q |
| Prompt | `session.new` | ctrl+n | ctrl+n |
| Prompt | `picker.open` | ctrl+r | ctrl+r |
| Prompt (**Amendment (CDA-379)**) | `model.open` | ctrl+l | ctrl+l |
| Model selector (**Amendment (CDA-379)**) | `model.select` | enter | enter |
| Model selector (**Amendment (CDA-379)**) | `model.toggleAll` | tab | tab |
| Model selector (**Amendment (CDA-379)**) | `mode.leave`, `run.cancel` | escape, ctrl+c | escape, ctrl+c |
| Prompt (**Amendment (CDA-387)**) | `model.openScoped` | alt+l | alt+l |
| Prompt (**Amendment (CDA-387)**) | `model.cycleForward` | ctrl+p | ctrl+p |
| Prompt (**Amendment (CDA-387)**) | `model.cycleBackward` | alt+p, ctrl+shift+p | alt+p |
| Scoped Models list (CDA-638) | Toggle, move when unfiltered, change level including `carry current` | Enter, Shift+Up/Down, Left/Right | Enter, Shift+Up/Down, Left/Right |
| Scoped Models list (CDA-638) | Filter both groups, clear filter before closing | typing, Esc | typing, Esc |
| Scoped Models list (**Amendment (CDA-387)**) | `mode.leave`, `run.cancel` | escape, ctrl+c | escape, ctrl+c |
| Prompt (**Amendment (CDA-383)**) | `thinking.open` | ctrl+t | ctrl+t |
| Prompt (**Amendment (CDA-383)**) | `thinking.step` | shift+tab | shift+tab |
| Thinking Level mode (**Amendment (CDA-383)**) | `thinking.set` | enter | enter |
| Thinking Level mode (**Amendment (CDA-383)**) | `mode.leave`, `run.cancel` | escape, ctrl+c | escape, ctrl+c |
| Prompt | `run.cancel` | escape, ctrl+c | escape, ctrl+c |
| Prompt | `notes.toggle` | ctrl+o | ctrl+o |
| Queue selection | `queue.sendNow` | enter | enter |
| Queue selection | `queue.edit` | e | e |
| Queue selection | `queue.delete` | d | d |
| Edit | `queue.editEnd` | enter | enter |
| Session picker | `session.resume` | enter | enter |
| Queue selection, edit, picker | `mode.leave` | escape | escape |
| Queue selection, edit, picker | `run.cancel` | ctrl+c | ctrl+c |

- `prompt.submit` runs a Coding Task with no run active and sends a Steer during one;
  `prompt.followUp` queues a Follow-up, or runs the text when no run is active (§3.8).
- `mode.leave` in an edit calls `queue.editEnd {itemId}` without text: the old text stays and the
  lock ends.
- Alt+Enter no longer starts a line. Up never enters the queue: it keeps moving between Prompt rows
  and stays free for a later Prompt history.
- On Windows, Windows Terminal takes Alt+Enter for full screen and VS Code takes Ctrl+Q, so Ctrl+Q
  is listed and Alt+Enter kept as a second, unlisted key. Ctrl+Enter arrives there as Ctrl+J.
- Fixed, outside the table: the arrows, Home and End, Backspace and Delete, Page Up and Page Down,
  and the Approval overlay with its deny reason, which keep their keys.
- The table is not exported in stage 1. Group 3's item 17 adds a `renderTui` parameter for a
  configured table, which Coding Agent reads from the configuration file.
- **Extension Shortcuts ([ADR 0011](./0011-extensions-api.md) §5.4)**: an Extension may register
  a named command `ext.<extension>.<name>` (where `name` matches `^[a-zA-Z0-9_-]{1,64}$`,
  forbidding `.`, so splitting on the last `.` is unambiguous) with a default key in the Prompt
  context only. On a key conflict, the built-in binding wins and the Session displays a notice.
  Group 3's item 17 owns user-configured rebinding of extension commands and its conflict policy.
- Unmeasured: what macOS Terminal, and iTerm2 and kitty with Option left as typed characters, send
  for Option+Return and Option+Up, so Alt+Enter and Alt+Up may not arrive there; and whether the
  kitty keyboard protocol reaches a native Windows process behind ConPTY, which decides whether
  Shift+Enter works there.
- **Amendment (CDA-379).** Delivery of Ctrl+L is unmeasured in Windows Terminal and the VS Code
  integrated terminal. Ctrl+L acts only in the Prompt context.
- **Amendment (CDA-383).** Tab and Shift+Tab are distinguished by the Shift modifier on the
  decoder's Tab key report. Ctrl+T and Shift+Tab act only in the Prompt context. Delivery of
  both keys is unmeasured in Windows Terminal and the VS Code integrated terminal.
- **Amendment (CDA-387).** Delivery of Ctrl+P, Alt+P, Ctrl+Shift+P and Alt+L is unmeasured in Windows
  Terminal and the VS Code integrated terminal, which may keep Ctrl+P for Quick Open. If it does,
  CDA-262's choice of key is reopened, not replaced. All four act only in the Prompt context. Without
  the kitty keyboard protocol Ctrl+Shift+P arrives as Ctrl+P, so the hints name Alt+P. CDA-270 gave
  the Scoped Models list Ctrl+O, which `details.toggle` keeps (CDA-415 D4), so the list takes Alt+L,
  beside the Model selector's Ctrl+L.

#### 8.8 Hints

- Hints show a binding's first key, so Windows' Alt+Enter stays unlisted. macOS shows key symbols
  (`⏎`, `⌥`, `⇧`, `⌃`, and glyphs for Up and Down) with `esc` spelled out; Linux and Windows show
  words, as in `Enter steer · Ctrl+Q follow-up · Shift+Up queue · Esc cancel · Shift+Enter new
  line`.
- Each mode lists, in order:
  - the Prompt during a run: steer, follow-up, queue, cancel, new line;
  - the Prompt with no run: run, queue, resume, new, quit (the cancel key twice);
  - the queue selection mode: send now, edit, delete, move, back, cancel run;
  - an edit: save, new line, keep old text;
  - the Session picker: open, move, close.
- **Amendment (CDA-379).** The idle Prompt adds `Ctrl+L model` after resume. The selector shows
  select, move, all models (or available only), and close, using the keys in effect.
- **Amendment (CDA-383).** The Thinking Level mode shows select, move, and close. In the Prompt
  context, show the current binding in brackets beside the Thinking Level on the first model row
  when it fits. On narrow terminals, drop the hint before shortening the model reference, and
  retain the level value when the label no longer fits. The Prompt's bottom-border hints stay as
  above.
- **Amendment (CDA-387).** The Scoped Models list shows applicable edit, move and close keys (CDA-638), and Page Up/Page Down first
  while they scroll a text that does not fit. The keys of the cycle and of the list are on the scope
  row (§8.2), not in the Prompt's bottom-border hints.

### 9. Command line

#### 9.1 Flags

**Amendment (CDA-638, CDA-646).** Only the interactive TUI accepts `--models`. All other
modes including `run`, one-shot, RPC and ACP refuse it with exit 2. Supply comma-separated
Model References, for example `--models anthropic/claude-sonnet-5:high,openrouter/some-model`.
A final colon followed by `off`, `low`, `medium`, `high` or `max` always sets the level here
only. Use the Settings File for a literal id ending that way. Empty or malformed entries exit
2. After Extensions load, unknown or ambiguous references exit 2 with suggestions. Keep the
first occurrence of a repeated model and give a notice. Keep entries without credentials or
blocked by an ignored Models File, skipping them in the cycle.

```text
coding-agent [--repo-root <dir>] [--worktree [name]]
             [-c | --continue | -r | --resume | --session <id>]
             [--model <model-reference>] [--provider <provider>] [--thinking <level>]
             [--models <list>]
             [--extension <path>]... [--no-extensions] [--trust-repo-extensions]
coding-agent sessions [--repo-root <dir>] [--worktree <name>] [--json]
```

- Root flags pick the Repository Root: `--repo-root <dir>` and `--worktree [name]`, which combine
  (§6.6).
- Session flags pick the Session within that root: `-c`/`--continue`, `-r`/`--resume` and
  `--session <id>`. At most one is allowed; two is a usage error, exit 2: "--continue and --session
  cannot be combined". With none, a new Session starts.
- **Amendment (CDA-371).** `--model` is optional and takes a Model Reference. `--provider` is allowed
  only with `--model`, which then names a literal model id within that provider. `--provider` alone
  is a usage error, "`--provider needs --model`". Without `--provider`, a known prefix before the
  first `/` selects that provider, with no fallback. Otherwise the whole text is a bare model id.
  Model ids may contain `/` and `:`. Empty text, leading or trailing whitespace, and a leading or
  trailing `/` are usage errors.
- **Amendment (CDA-375).** Model flags apply at the initial opening only. In a saved Session,
  a successful CLI override is a deliberate selection and is saved immediately. In a new Session,
  the selection stays in memory until the first Coding Task is accepted for starting.
- **Amendment (CDA-378).** `--thinking` is optional and accepts `off`, `low`, `medium`, `high`,
  `max`, or `default` at the initial opening only. `default` omits the level and drops a resumed
  Session's level. An unsupported explicit level exits 2 with the supported choices before opening
  the TUI and releases any Session lock.
- Model Reference lookup is exact and case-sensitive. A bare id must match exactly one known model,
  regardless of Credential Status. Ambiguity lists every matching full reference. An unknown model
  can suggest at most three full references, ranked by the entire text as another provider's id,
  exact id elsewhere, case or dot/dash equivalence, substring of id or name, then edit distance of
  at most two. Within each rank, full references are ordered lexicographically. Suggestions never
  select a model.
- `-c` and `-r` are the only short flags, as in Pi and Claude Code. The parser gains valueless flags
  and `--worktree`'s optional value.
- `coding-agent run` takes none of the root (`--worktree`), Session, or `--trust-repo-extensions`
  flags (still answering "unknown flag"). Its `--model` is required (ADR 0005 §3). Among the Extension flags ([ADR 0011](./0011-extensions-api.md) §2.4–§2.5), it
  accepts repeatable `--extension <path>` unless `--profile terminalbench` is set, and
  `--no-extensions` as a no-op (auto-discovery is already off in Headless mode, including under
  `--profile terminalbench`) so shared invocation scripts work across modes.
- Extension flags ([ADR 0011](./0011-extensions-api.md) §2.4): `--extension <path>` is repeatable
  and loads a specific file or extension directory; `--no-extensions` disables auto-discovery while
  still loading explicit `--extension <path>` entries (accepted as a no-op on `coding-agent run`);
  `--trust-repo-extensions` opts in to loading repository-local extensions under
  `<repoRoot>/.coding-agent/extensions/` in Interactive mode.
- There is no `--no-session` in stage 1.

#### 9.2 `--session <id>`

- It takes an id, never a path: at least 4 characters of hex digits and `-`, matched without case
  against the `<id>` in `<time>_<id>.jsonl` file names, so the lookup reads names only. Anything
  else is a usage error. A full id always wins over a prefix.
- With no root flag it searches this Repository Root's folder first and, only when nothing matches
  there, every folder under `sessions/`. A prefix that matches there therefore wins over a full id
  under another root (CDA-196). A match found elsewhere opens the Session in its header
  `repoRoot`, which becomes the process's Repository Root; §6.6's rule that the root never changes
  within a process still holds. A working directory that is no usable Repository Root, such as a
  read-only folder, has no Sessions of its own, so a Session still opens from it (CDA-196).
- With `--repo-root` or `--worktree <name>` it searches only that root. A Session that exists only
  under another root exits 2 and names that root, listed as a candidate: "No Session 1a2b in
  ~/shop. Found in other Repository Roots:" (CDA-196).
- An ambiguous prefix, judged within the scope that matched, exits 2 and lists up to 5 candidates
  (short id, name, root, last activity). No match exits 2: "No Session 1a2b in any Repository Root",
  or "No Session 1a2b in ~/shop" with a root flag. The candidates are listed newest first by last
  activity, then "and 2 more" when there are more (CDA-196).
- A held Session gets §5.6's refusal, and a gone `repoRoot` gets §6.10's. A damaged or newer file
  gets §9.3's, naming `Session "fix login redirect"`, and so does a file whose name looks like a
  Session file's but whose first line is no header. All of them come before the check for a
  terminal, as for `--continue` (CDA-196).

#### 9.3 `--continue`

- It opens the newest Session by last activity (§4.12) in the picked root.
- It exits 2 before the TUI draws when there is none ("No Session to continue in ~/shop") and when
  the newest is damaged or newer ("The latest Session, "fix login redirect", is damaged. Use
  --resume to pick another."), as §5.6 does for a held one. A newer Session has no readable name, so
  the message gives its short id: "The latest Session, 0b8f7a2e, was saved by a newer Coding Agent."
  These refusals come before the check for a terminal (CDA-193).
- A newest Session cut off by a crash resumes normally (§4.8).

#### 9.4 `--resume`

- It starts a new Session as a plain start does, with its lock and startup notices, and opens the
  TUI with the Session picker showing, as Ctrl+R does.
- Enter resumes through `session.resume`, taking the new lock first (§5.5). Esc leaves the picker
  into the new Session, which has no file yet. An empty root shows an empty picker.

#### 9.5 The model follows the Session

**Amendment (CDA-375).** Choose one source in this order:

1. Initial `--model` and optional `--provider`.
2. The saved selection of the Session opened by `--continue` or `--session`, if present.
3. `defaultModel` from the Effective Settings (ADR 0016 §3.3).
4. The saved selection of the most recently active Session with a selection in the Repository Root.
5. The equivalent history of the starting checkout, only when started with `--worktree`.
6. **Amendment (CDA-516).** None: the Session opens with no model.

A legacy Session's last physical Model Turn supplies its selection when there is no
`session_model_selected` record. A deliberate selection counts as activity. Opening a Session
for inspection does not advance its activity (§4.12).

- **Amendment (CDA-371).** A model read from a Session is looked up by its saved provider and id.
  A selected model row also supplies an exact identity. Only typed Model References use the grammar
  in §9.1.
- **Amendment (CDA-372).** A resumed Session's model is its saved selection (§4.11), looked up by its
  saved provider and id. A Coding Task that opened no Agent Run is shown and never sent again.
- **Amendment (CDA-375).** After choosing the source, check whether its candidate is an Available
  Model. A physical model needs usable provider configuration and Credential Status `ready`,
  `keyless` or `failing`. The offline check makes no network request and runs no Key Command.
  A saved Virtual Model needs its exact Extension registration. A failed check identifies the
  source and reason, and no lower-priority source is tried.
  A saved selection is checked after reading its file under the lock and before writing to it.
- **Amendment (CDA-516).** What a failed check does depends on whether the person can put it right
  from the Full-screen TUI, by signing in or by selecting another model:

  | Source | Failed check | Result |
  | --- | --- | --- |
  | `--model` | any | exit 2 |
  | a saved selection, of the opened Session or from history | any | opens with no model |
  | `defaultModel` | its model has no credential | opens with no model |
  | `defaultModel` | unknown, ambiguous, or an unusable provider configuration | exit 2: its file has to be fixed |

  A start that opens says why in a Session notice (§7.2). An exit releases the Session lock.
  Sessions that cannot be listed still exit 2, and so does a start off a terminal.
- **Amendment (CDA-516).** With no model, nothing calls a model until the person selects one: Coding
  Tasks and Manual Compaction are refused (§7.3). Signing in selects nothing by itself. Ctrl+N
  keeps the Session without a model. Ctrl+R takes the target Session's selection when it is usable
  and otherwise stays without one, with a notice. A selection takes effect at once, with no restart.
- **Amendment (CDA-375).** Ctrl+N keeps the current selection. Ctrl+R checks the target Session's
  selection, and retains the current selection with a notice when the target has none or its
  selection is unusable. The retained selection stays in memory until the person makes a
  deliberate selection or a Coding Task is accepted for starting. The Controller's `model.select`
  Action checks an exact identity and persists a deliberate change immediately for a saved Session.
  The change takes effect at the next Agent Run. An active Agent Run keeps its execution binding.
- **Amendment (CDA-375).** Coding Agent requests use the last physical Model Turn. Session naming
  starts beside the first physical turn (§4.10), and Cache Warming replays the captured Model Turn.
  An unusable physical model skips optional requests. Required operations such as Manual
  Compaction report the reason they cannot proceed.
- **Amendment (CDA-384).** Extension Reload preserves the Session's selected provider and model id.
  If that exact identity is no longer Available, the next Agent Run refuses to start and does not
  select a replacement. When a later reload restores the registration, the retained selection can
  run again. An already active Agent Run keeps its captured physical Model and credential binding.

- **Amendment (CDA-382, CDA-638).** `--models` replaces the saved list for the process, even
  across `/reload`, without writing it. Scoped Models take no part in the order above and do not limit which
  models can be selected. A cycle moves through the entries that resolve to an Available Model, in
  effective list order, and wraps. From a model outside that set, `next` takes the first entry and `previous`
  the last. A cycle is a deliberate selection, with the checks, the persistence and the effect on
  the next Agent Run that `model.select` has. With no usable entry it is refused with
  `no_scoped_models`, and with only the current model with `no_other_scoped_model`. It never moves
  through every Available Model instead.
- **Amendment (CDA-382).** Every valid entry keeps its place. An entry that has named a model keeps
  naming that `{ provider, id }` until the person changes the entry's text or Coding Agent exits. A
  Reload settles this at its end, after `session_start`. While the model is gone the entry is
  skipped, and no other model takes its place. A Session can still be on that model, and then the
  entry gives a new Session its level. An unknown or ambiguous Model Reference, a missing
  credential, a blocked configuration and a repeat of an earlier entry's model each skip the entry
  with a reason. After the Extensions load, one startup notice joins the Settings File's problems
  with the unknown, ambiguous and repeated entries. It names entries by position and Settings File,
  never by their text. Missing credentials and blocked configurations add no notice.

**Amendment (CDA-376) — `coding-agent models`.** This command lists the models that a person can
select, or with `--all` every known model:

```text
coding-agent models [--provider <id>] [--search <text>] [--all] [--json]
                    [--repo-root <dir>] [--extension <path>]... [--no-extensions]
```

- It is offline and read-only. It needs no Git repository and makes no Session, Session lock or
  Worktree. It reads the Credentials File without a lock or a refresh, and it has no Approval
  Policy. It runs no Key Command and sends no Model Interaction.
- `--provider` matches a provider id exactly, with case. `--search` matches part of the full
  reference or of the name, without case. The filters combine with AND. Only `--extension` may
  repeat.
- The default is the Available Models. The table has the columns MODEL, NAME and STATUS, sorted by
  provider id and then model id. MODEL is the full reference and is never cut. STATUS is the shared
  Credential Status label, or `blocked (configuration)`. The table shows control characters and
  bidirectional controls as escapes, such as `\u001b`. With no model to list it prints no table.
- `--json` prints `{ schemaVersion: 1, models, problems }`, with the same filters and order. An
  unknown `contextWindow`, `maxOutputTokens` or `cost` is `null`, and a known zero rate is 0.
  `thinkingLevels` lists the supported level names from `off` to `max`, and is empty when none is
  declared. `credentialStatus` has `state`, `source`, `note` and `failure`. No credential, endpoint,
  header or provider wire value is printed.
- **Amendment (CDA-389).** A registered Virtual Model is available and participates in the
  same filters and ordering. STATUS, `statusLabel` and `kind` say `virtual`. In JSON,
  `credentialStatus`, `configuration`, `contextWindow`, `maxOutputTokens`, `thinkingLevels`
  and `cost` are null. Inspection never routes.
- Each problem has `id`, `code`, `severity`, `source`, `provider`, `field`, `message` and
  `blocking`. A model's `configuration.blockingProblemIds` names problems of the same document. The
  filters never hide a problem.
- A diagnostic of an Extension that loaded, such as a skipped provider or a tool that it cannot
  unregister, is a problem with severity `warning`. It does not change the exit code.
- Standard output holds only the listing. Notices go to standard error, as does what an Extension
  prints with `console` or `node:console`. That text is redacted, and a failed write of it counts
  as any other output write failure.

| Case | Exit code |
| --- | --- |
| A listing, or no model to list, with one hint on standard error | 0 |
| A Credentials File that cannot be read: a warning, and no Provider Login | 0 |
| A usage error, an unknown `--provider` or an unusable `--repo-root`, with nothing on stdout | 2 |
| An invalid Models File, a failed `--extension`, or a Global Settings File problem that `run` refuses, read only with `--extension`: the listing of what is left, and the problems | 2 |
| An unexpected failure | 70 |

A closed pipe exits 0 and any other write failure exits 2 (ADR 0004 §6). What is left after an
invalid Models File follows its whole-file rule: none of its declarations is used, and a built-in
provider whose entry set a credential or an endpoint stays blocked.

#### 9.6 `coding-agent sessions`

- A second command word beside `run`. `--worktree <name>` reads that Worktree's list without
  creating or recreating it; with its folder gone it exits 2: "No worktree <name>". There is no
  `--all` in stage 1.
- It is read-only: it reads locks as §5.7 does and never takes or deletes one.
- It prints to stdout and exits 0. The first line names the root, and a missing or empty sessions
  folder prints "No Sessions in ~/shop". A folder it cannot read exits 2 with the error. Usage
  errors exit 2, internal errors 70.
- The table lists the newest first:

```text
Sessions in ~/shop
ID        ACTIVE   TASKS  MODEL                        STATUS                    NAME
1a2b3c4d  2h ago   3      anthropic/claude-sonnet-5-5                            fix login redirect
9f8e7d6c  1d ago   1      google/gemini-3-pro          open elsewhere (PID 4242) add retry to fetch
5a6b7c8d  3d ago   -      openai/gpt-5                 damaged                   refactor auth
0c1d2e3f  5d ago   -      -                            newer                     -
```

- ID is the first 8 characters, enough for `--session`. ACTIVE is a relative time, as in the picker.
  MODEL is the Session's model (§4.11).
- STATUS is empty for a free Session, else `interrupted`, `open elsewhere (PID 4242)` (or
  `(PID 4242 on build-01)` for another host), `damaged` or `newer`. `current` never appears, since
  this process holds no Session.
- A damaged row shows what was read before the bad line, with no task count. A newer row shows only
  the id and the file's mtime. NAME is cut to the terminal width only when stdout is a TTY.
- `--json` prints the `ok` payload of `session.list`, `{ root, sessions }`, plus `schemaVersion: 1`:
  full ids, `lastActivity` in epoch ms and §7.6's status objects. An empty root gives
  `"sessions": []`.

#### 9.7 Resume line on exit

- After the TUI closes, when the Session has a file, Coding Agent prints to stdout:
  `Session "fix login redirect" saved. Resume: coding-agent --session 1a2b3c4d`. With §9.2 and §9.5
  the command works as it stands from any folder.
- It prints after a Quit and after a signal. The id is the shortest start of the Session id, at
  least 8 characters long, that no other Session under `sessions/` starts with, matched without
  case, and the whole id when `sessions/` cannot be read (CDA-196).
- In a process started with `--worktree`, only §6.8's line prints. A removed Worktree prints no
  resume line, since its root is gone.

#### 9.8 Worktrees opened without `--worktree`

- Worktree behaviour (§6.8's cleanup and §6.11's notices) applies only to a process started with
  `--worktree`. Opening a Worktree's Session with `--session <id>`, or starting inside the Worktree,
  treats it as a plain Repository Root that this process never removes.
- Every opener whose Repository Root lies under `<CODING_AGENT_HOME>/worktrees/` still waits on a
  removal guard (§6.9), so a `--session` open cannot land in a Worktree another process is removing.

### 10. Tests

- Agent Core, with fake ports: I1 to I4, Closing Tool Results, Outcome Notes, a throwing
  `TranscriptWording` and `SteerSource`, `steer_taken`'s place in each of its four orders, and a
  Candidate Completion with a Steer waiting, below and at a Run Limit (ADR 0002 §8), and a
  cancellation between `assistant_message_completed` and the first `tool_call_queued`. For every run
  in the suite, `transcriptFromRunEvents` equals `snapshot().transcript.slice(carriedMessages)`.
- Unit tests of the pure decisions: the held-or-stale rule (§5.3) with injected probes; the Worktree
  name rule and generated names; §6.5's case and §6.8's keep-or-remove decision over injected git
  facts; the flag parser's usage errors; `--session` matching (scope order, full id over prefix,
  ambiguity) and §9.5's model choice over listing facts; and the `sessions` table and `--json` from
  fixed list entries.
- Real processes, files and git in `packages/coding-agent/tests`, with `CODING_AGENT_HOME` in a
  temporary folder, on Linux and Windows per pull request and on macOS after merge:
  - N Bun processes racing for one Session lock produce exactly one winner; a holder killed with
    SIGKILL leaves a lock that is judged stale and taken over; two reclaimers racing on one stale
    lock produce one winner; `kill(pid, 0)` reports `ESRCH` for a reaped child; SIGHUP releases the
    lock, on Linux and macOS only, with `skipIf` on Windows, where a test cannot raise SIGHUP in
    another process;
  - Worktrees in temporary repositories: create, reopen, and recreate from a kept branch; the
    refusals outside git, with no commits and for a missing §6.6 subfolder; `.worktreeinclude` with
    anchored and unanchored patterns, symbolic links skipped on both sides, and no overwrite; each
    keep reason, and a removal that loses nothing; the guard against an opener racing a removal; and
    a `post-checkout` hook that sees no provider credential;
  - `--session` across two roots, the `--continue` refusals, and `sessions` on a damaged and a newer
    file;
  - a Session file cut right after an `assistant_message_completed` with Tool Calls, which resumes
    with each call closed (§4.8).
- Mode checks skip with `noModeBits` on Windows. Symbolic-link cases run on all three OSes, as the
  Tools tests do.
- A type-level test in `coding-agent` checks that the controller's Actions are assignable to
  `TuiActions`. `tui` tests pass `keySet` and `hints` explicitly.
- End-to-end tests on recorded fixtures cover two terminals on one Session, and Worktrees. They run
  on the existing harness in `packages/coding-agent/tests/support` (`record-provider.ts`,
  `replay-provider.ts`, `fake-tui.ts`), and the scenarios to record are chosen with the build
  tickets.

### 11. Out of scope

- Compaction: Group 1's next stage, waiting on Group 3's items 6 and 7.
- Background Sessions, and switching Session while a Coding Task runs.
- Slash commands: Group 2's router binds `/new` to `session.new` and `/resume` to the Session
  picker once it exists.
- A footer.
- A limit across a whole Session.
- Sessions in `coding-agent run`: headless keeps one Coding Task, no Prompt Queue and no Session
  file.
- Session retention: nothing deletes old Session files until a settings file exists.
- Remote clients, with their reconnect protocol (a snapshot plus numbered updates) and a lock per
  client.
- `--no-session` and `coding-agent sessions --all`: no stage 1 feature needs them, tests isolate
  their files with `CODING_AGENT_HOME`, and adding them later changes no file format.
- Branching a Session, renaming a Session, a takeover flag for a held lock, and a sweep of stale
  locks or Worktrees.

### 12. Amendments

**Amendment (CDA-636, CDA-646).** Include each Advisor Review once in Session Usage
both live and on Resume. Preserve its separate cost, subscription backing and unknown cost on
incomplete Usage. See [ADR 0031](./0031-advisor-review.md) for display and §4.2 for persistence.

On 2026-11-26, [CDA-130](https://datn-fit-hcmus.atlassian.net/browse/CDA-130) amended this record:

- **Session Usage** (§7.2): `ControllerState.session` gains `usage?: SessionUsage`,
  `{ inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?, costUsd? }`. The Session
  Controller adds each appended `model_turn_completed` with the shared turn-cost rule
  (`totalFromProvider ?? total`; a Model Turn with tokens and no cost makes the cost unknown) and
  sends a `state` update. When a Session opens, it sums the Session file's `model_turn_completed`
  events into the `opened` state. It never reads `run_settled` usage. `usage` absent means no Model
  Turn has completed; `costUsd` absent means the cost is unknown, not zero. The naming request
  (§4.10) is not counted.
- **TUI** (§8.1): `TuiModel.session` mirrors the field. The adapter maps it with the other
  `session` fields, and `projectSessionLogEntry` does not sum usage.

On 2026-12-02, [CDA-230](https://datn-fit-hcmus.atlassian.net/browse/CDA-230) ([ADR 0011](./0011-extensions-api.md))
amended this record:

- **Session file `extension_entry` record** (§4.2): added `{ schemaVersion: 1, record: "extension_entry", occurredAt, extension, customType, data }` for non-LLM Extension state persistence without bumping `schemaVersion`.
- **Session Controller Extension state, notices, and Actions** (§7.2, §7.3): `ControllerState`
  carries `pendingDialogs`, `statuses`, and `widgets` as JSON data (defined in ADR 0011 §5.5),
  mapped onto `TuiModel` by the adapter; added Session notices for skipped repo extensions, lagging
  observers, unloaded Resume entry owners, and shortcut conflicts; `ControllerActions` adds async
  `extensions.reload` and `dialog.resolve { dialogId, value }` (per-`kind`, see §7.3).
- **TUI Extension surfaces and shortcuts** (§8.1, §8.2, §8.7): `TuiModel` mirrors
  `pendingDialogs`, `statuses`, and `widgets`, and `TuiActions` mirrors `dialog.resolve`. Extension
  Dialogs share the Approval overlay slot in a single FIFO arrival queue; Extension Statuses appear
  on the right side of the bottom border alongside counts (or on a dedicated footer row once `#17`
  adds one, dropped first on narrow terminals); Extension Widgets sit between the Session separator
  and the Queue strip or Prompt separator (see §8.2 for layout and drop order); and Extension
  Shortcuts register `ext.<extension>.<name>` (`name` forbids `.`) in Prompt context with
  built-in-wins conflict resolution.
- **Extension CLI flags and credential snapshot** (§9.1, §9.5): added repeatable
  `--extension <path>`, `--no-extensions`, and `--trust-repo-extensions`; §9.5 credential checks
  (including `Ctrl+R`) read the startup credential snapshot defined in ADR 0001 §8.

On 2026-12-03, [CDA-212](https://datn-fit-hcmus.atlassian.net/browse/CDA-212) amended this record:

- **Outcome Notes** (§2): `maxCostUsd` formats `{limit}` from `failure.details.limit` as `$`
  followed by four decimal places (such as `"$0.5000"`).

On 2026-12-03, [CDA-213](https://datn-fit-hcmus.atlassian.net/browse/CDA-213) amended this record:

- **Session Usage row** (§8.1, §8.2): `ControllerState.session.usage` is mirrored on
  `TuiModel.session`, and the frame draws a one-row **Session Usage row** directly under the
  Prompt and above the bottom border, reserving one row in `frameLayout`. The row is the last row
  inside the frame: top border → Session view → Session separator → Extension Widgets → Queue
  strip → Prompt separator → Prompt → Session Usage row → bottom border. Fields appear in order
  `↑ ↓ R W $` (`↑0 ↓0` when `usage` is absent; `R` and `W` only above `0`; `$` hidden when
  `costUsd` is absent), formatted with `formatTokens` and `formatCost`, and narrowed on narrow
  terminals by dropping `W`, then `R`, then `↑↓`, then truncating with `…` (keeping `$` when cost
  is known, and truncating `↑↓` with `…` when cost is absent). On short terminals the row drops
  after the Session view but before the Prompt separator and Queue strip, so the Queue strip stays
  longer than the row. The row shows only Session Usage: Group 3 `#17` owns whether it grows into
  the dedicated footer row that also carries Extension Statuses ([ADR
  0011](./0011-extensions-api.md) §5.2); until then, Extension Statuses stay on the bottom border.

On 2026-12-05, [CDA-192](https://datn-fit-hcmus.atlassian.net/browse/CDA-192) amended this record:

- **Naming request cap** (§4.10): the output cap of about 32 tokens for every provider is replaced
  by 1,024 tokens for `anthropic` alone, and no cap for the other providers. A 32-token cap failed
  on OpenAI reasoning models, which reject `max_tokens`, and on models that spend it reasoning.
- **Finished answers only** (§4.10): an answer whose finish reason is not `end_turn` or
  `stop_sequence` is a failure, so a cut answer never becomes the name.

On 2026-12-05, [CDA-195](https://datn-fit-hcmus.atlassian.net/browse/CDA-195) amended this record:

- **Redacting before the model is known** (§4.4, §9.5): the interactive path reads Session files
  before it chooses the model, so its redactor replaces every provider credential set in the
  environment, not only the model's. ADR 0001 §8's startup snapshot becomes its source once it
  exists.
- **Terminal check first** (§9.5): the model is checked after the check for a terminal, which comes
  before any lock or Worktree, so off a terminal a model that would fail its check exits 2 as the
  missing terminal.
- **Given flags checked first** (§9.5): `--model` and its optional `--provider` depend on no Session
  file, so
  they are checked right after the check for a terminal, before any lock or Worktree, and a mistyped
  model leaves no Worktree or branch behind. A model taken from a Session keeps the order of §9.5.

On 2026-12-06, [CDA-202](https://datn-fit-hcmus.atlassian.net/browse/CDA-202) amended this record:

- **Picking in a Worktree** (§6.10, §9.2, §9.3): with `--worktree <name>`, a Session flag picks its
  Session only once the Worktree is open, since its root may not exist before. Its refusals, such
  as "No Session to continue", a held, damaged or newer Session, or an id that only another root
  has, therefore come after the check for a terminal, and a refusal after §6.5's case 3 keeps the
  recreated Worktree. The case 4 refusal still comes before any lock, folder or branch.
- **Usage error** (§6.10): `--worktree` with no name plus a Session flag exits 2 with
  "--continue needs the name of the worktree: --worktree <name>", naming the Session flag given.
- **Starting checkout's model** (§9.5): the starting checkout's Repository Root is searched only in
  a process started with `--worktree`. A start inside a Worktree without it has no other root. A
  sessions folder of the starting checkout that cannot be read exits 2, as the Repository Root's
  own does.
- **`sessions --worktree`** (§9.6): it starts git to find the repository's Worktree folder, so it
  goes through ADR 0001 §8's hardening first and starts git as §6.12 does. A Worktree folder that
  exists is listed by its path, whether or not git still registers it.

On 2026-12-06, [CDA-235](https://datn-fit-hcmus.atlassian.net/browse/CDA-235) ([ADR 0011](./0011-extensions-api.md))
amended this record:

- **Headless `--no-extensions` flag** (§9.1): `coding-agent run` accepts `--no-extensions` as a
  no-op (auto-discovery is already off in Headless mode, including under `--profile terminalbench`)
  so shared invocation scripts work across Interactive and Headless modes, while `--extension <path>`
  remains rejected under `--profile terminalbench`.

On 2026-12-06, [CDA-236](https://datn-fit-hcmus.atlassian.net/browse/CDA-236) ([ADR 0011](./0011-extensions-api.md))
amended this record:

- **`session.submit` handled reply** (§7.3): when an Extension's `input` hook returns
  `{ action: "handled" }` (`ADR 0011 §4.1`), `session.submit` short-circuits without opening an
  Agent Run or queuing and replies with `{ ok: true, handled: true }` (mirrored in `TuiActions`).

On 2026-12-07, [CDA-284](https://datn-fit-hcmus.atlassian.net/browse/CDA-284) ([ADR 0012](./0012-prompt-cache-warming.md))
amended this record:

- **Session file `usage` record** (§4.2): added
  `{ schemaVersion: 1, record: "usage", occurredAt, kind: "cache_warm", provider, model, usage, subscriptionBacked?, note? }`
  (**Amendment (CDA-389)**, see §8.2)
  without bumping `SCHEMA_VERSION` (`1`). `usage` strips `Usage.raw` and passes through
  `redactValue`. Only completed, non-aborted refreshes are written; failed/aborted refreshes are
  dropped. Excluded from `transcriptOf(log)`, `lastModelOf(saved)`, and `Run Limits`.
- **Listing `lastActivity` exclusion** (§4.12): `record: "usage"` (`kind: "cache_warm"`) entries
  do **not** advance `lastActivity`, so background `idle` Cache Warming never reorders `--continue`
  or the Session picker ahead of recent interactive work.
- **Session Usage and Session lock safety** (§5.5, §7.2): successful `cache_warm` refreshes fold
  into `ControllerState.session.usage` (`Session Usage`) both live and on Resume (`usageOf(log)`),
  while `name` record usage remains excluded (§4.10). `CacheWarmer` runs synchronous
  fire-and-forget abort before `onSessionShutdown`, inside `adopt(next)` before `next.commit()`
  releases the old `Session lock`, on `extensions.reload` before the old `ExtensionRunner` is
  invalidated, and in `stop()` before releasing `<id>.lock`.
- **Cache warming status pull getter and coalesced `"meta"` notices** (§7.2, §8.1):
  `SessionController` exposes synchronous `cacheWarmingStatus()` without altering `ControllerState`
  or `TuiModel`. When `notices.cacheWarming` is enabled (`<CODING_AGENT_HOME>/settings.json` or
  `CODING_AGENT_CACHE_WARMING_NOTICES`), `projectSessionLogEntry` tail-coalesces consecutive
  `cache_warm` entries with matching `note` into a `"meta"` notice.
- **`sessionNamer` cache retention** (§4.10): naming requests pass `cacheRetention: "none"`, omit
  `sessionId`, and bypass `CacheWarmer` interception. **Amendment (CDA-368).** Cache Warming
  replays the Thinking Level of the captured Model Turn, including omission.

On 2026-12-08, [CDA-292](https://datn-fit-hcmus.atlassian.net/browse/CDA-292),
[CDA-293](https://datn-fit-hcmus.atlassian.net/browse/CDA-293),
[CDA-294](https://datn-fit-hcmus.atlassian.net/browse/CDA-294),
[CDA-296](https://datn-fit-hcmus.atlassian.net/browse/CDA-296) and
[CDA-297](https://datn-fit-hcmus.atlassian.net/browse/CDA-297), recorded in
[ADR 0013](./0013-context-compaction.md), amended this record. A Session compacts its Transcript
inside its Agent Runs, and the person can ask for a Manual Compaction while no Agent Run is active.
These sections changed in place: §2, §4.2, §7.2, §7.3, §8.1 and §8.7.

- **Model-facing wording** (§2): §2 gains the Compaction Summary and the texts of the summary
  request: its system prompt, the blocks of its user message, the instructions and the focus
  block.
- **Prompt Queue during a Manual Compaction** (§3.3, §3.6, §3.8): while a Manual Compaction runs,
  no Agent Run opens and the Session does not change. Waiting Follow-ups keep waiting, and
  `waiting` does not change. A submission is refused with `compacting`, and the TUI puts its text
  back in the Prompt. The person presses Enter again after the compaction, at most 120 seconds
  later. Sometimes the edit of the head Follow-up ends during the compaction, after a run that
  succeeded. Then that Follow-up's run opens as soon as the compaction ends, whatever its outcome.
  Holding the text and sending it after the compaction, like Pi's third queue, was rejected. It
  needs a new kind of queued item with its own edit and delete rules.
- **The `compaction` record** (§4.1, §4.2): at the end of a Manual Compaction, Coding Agent writes
  one `compaction` record, whatever its outcome. The record holds the data of
  `compaction_completed` (ADR 0002 §8, as amended), so one fold and one usage sum serve both forms
  of compaction. All three outcomes are written, because a failed or cancelled summary request can
  cost money. No line marks the start. One line is atomic, so a crash cannot leave a summary
  without its usage. A request that the Action refuses writes nothing, and the focus text is not
  stored. The Session file keeps the `details` of `compaction_completed`, as it keeps Tool Result
  `details`, and ADR 0013 §10 gives their fields.
  - Rejected: a `compaction` record plus the `usage` record of
    [CDA-281](https://datn-fit-hcmus.atlassian.net/browse/CDA-281), because a crash can split the
    two lines.
  - Rejected: writing completed compactions only, because the cost of a failed summary request then
    vanishes.
- **Versions** (§4.2): the `compaction` record and the `event` lines of `compaction_started` and
  `compaction_completed` carry `schemaVersion: 2`. Every other line keeps `schemaVersion: 1`. The
  reader's `SCHEMA_VERSION` becomes 2, and `versionedSerializer` takes the version per record. An
  older build that meets a version 2 line lists the file as newer and refuses its resume. A
  Session that never compacted stays readable by an older build. Earlier records kept version 1,
  because a reader that skips them stays correct. A reader that skips a compaction sends the
  replaced messages again, and today's `transcriptFromRunEvents` throws on an unknown Run Event
  type. Version 2 on every line was rejected, because no Session file of the new build then opens
  in an older one. `events.jsonl` keeps its own rule (ADR 0005 §1, 2026-12-08 amendment).
- **Deriving the Transcript** (§4.6): `transcriptOf(log)` becomes a fold over the log in file order.
  Each entry changes the current Transcript:
  - An Agent Run folds its Run Events from the current Transcript,
    `transcriptFromRunEvents(carried, events)` (ADR 0004 §10, as amended).
  - An `interrupted` record appends its Closing Tool Results, then its Outcome Note, as today.
  - A `compaction` record with outcome `completed` replaces the Transcript with
    `[summary, ...transcript.slice(cutPoint)]`. Failed and cancelled records change nothing.

  In both forms, `cutPoint` is an index into the Transcript at that point of the fold. The fold
  rebuilds the Transcript that the compactor saw, and redaction does not change the number of
  messages, so no id pointer is needed. The fold also returns the latest compaction: its `details`,
  and the length of the Transcript right after it. That length is where the messages after the
  latest compaction begin (ADR 0013 §3). Message 0 is a Compaction Summary in every Session that
  holds a completed compaction, and in no other Session.
- **A compaction that cannot be applied** (§4.6): examples are a `cutPoint` out of range, a summary
  that is not a `UserMessage` with text, and a result that fails I3. The resume of such a file is
  refused as damaged. The fold never skips such a compaction, because that sends the replaced
  messages and can overflow. `interruptedRunOf` also folds the open run from its carried Transcript,
  because a compaction inside the run indexes into the whole Transcript.
- **The latest compaction in a live Session** (§4.6, §7): the Session Controller computes the latest
  compaction with the same fold over its own log, after each Agent Run settles and after each
  Manual Compaction. It binds the result into the port of the next Agent Run. Resume and the live
  Session use one function.
- **After a crash** (§4.8): a crash between `compaction_started` and `compaction_completed`
  replaces nothing, and the run gets an `interrupted` record, as today. A compaction runs after the
  Tool Results of its batch, so no Tool Call is unanswered at that time. The record holds only
  the Outcome Note. A crash during a Manual Compaction leaves no line, so nothing needs repair. A
  failed write reads like a crash at that point.
- **Redraw** (§4.9): every row stays. A compaction adds one row where it happened, and the
  compacted rows stay above it. The `compaction` record becomes a Session log entry like
  `interrupted`: `SavedLogEntry` gains `{ type: "compaction", ... }`. The live Session Controller
  publishes the same entry at the end of a Manual Compaction, so the live view and the redraw
  match. An `interrupted` record ends a running compaction, and its row becomes `cancelled`, like a
  running Verification. Pi's resumed view, which draws only the summary and the Kept Messages, was
  rejected. The Session view is the person's record, not the model's context.
- **Listing** (§4.12): a `compaction` record advances the last activity, because the person asked
  for the compaction. Coding Tasks still count the `run_started` lines, which stay in the file.
  There is no "compacted N times" field.
- **Accepted limits** (§4.13): a crash during a Manual Compaction loses the cost of its summary
  request from Session Usage. The listing parses lines and does not fold. So a well-formed
  compaction line that cannot be applied shows only at its resume, which is refused. Only a bug or
  a hand edit writes such a line, because `applyCompaction` checks the result before the write. A
  fold of every file on each listing was rejected for its cost.
- **State** (§7.2): `ControllerState` gains `compaction` and `context`.
  - `compaction` is present from the start of a Manual Compaction until its `compaction` entry is
    published. The controller appends the entry before it clears the field, so a client never sees
    the field go without the row. Automatic Compaction adds no field, because its rows show it.
  - `context` holds the Context Tokens of the next request, measured as `shouldCompact` measures
    them (ADR 0013 §3), and `window` from `contextWindowFor` (ADR 0013 §4). Coding Agent updates it
    after each Model Turn, after each compaction, after a Session switch and on resume. `estimated`
    is true after a compaction until a later Model Turn reports usage, and while no usage exists.
    `context` changes with `session.model`, because each Agent Run resolves its own Context Window.
  - The adapter maps them to `TuiModel.compaction` and `TuiModel.session.context`.
- **Session notices** (§7.2): no Session notice reports the outcome of a compaction, because the
  compaction row shows it. One new notice reports the thrash guard, at most once per Agent Run. The
  port reports the guard through a callback that Coding Agent binds as it composes the run. Like
  the other live notices, it does not come back after a resume. A failed write of the `compaction`
  record adds the existing notice "This Session is no longer saved". The live Session keeps the
  compacted Transcript, as a run goes on after a failed write.
- **Actions** (§7.3): `session.compact` and `compaction.cancel` join the table, and `compacting`
  joins the refusals of the Actions that open a run or change the Session.
  - `session.compact` runs only while no Agent Run is active. Automatic Compaction already covers a
    run. Its checks run in the order of the table. `failed` covers a Session switch or an Extension
    Reload under way, with the messages of the other Actions.
  - The controller trims the focus text, and empty text means no focus. The limit is 2,000 Unicode
    code points of the trimmed text, not UTF-16 units. Longer text is refused, never cut.
  - `nothing_to_compact` follows ADR 0013 §11, and the refusal calls no model.
  - The reply carries `compactionId` as soon as the compaction starts, as `session.submit` carries
    `runId`. Coding Agent issues the id with its `IdSource`, as `compaction-<uuid>`. The outcome
    arrives as the `compaction` entry and in the state.
  - `compaction.cancel` aborts the signal of the summary request. The record is written as
    `cancelled`, with the usage reported. The Action is refused with `settled` for a compaction
    that is not the one running.
  - `compacting` refuses `session.submit`, `queue.sendNow`, `session.new`, `session.resume`,
    `extensions.reload`, `app.quit` and a second `session.compact`. `session.submit` checks it
    before and after the Extension `input` hooks, as it checks a Session switch.
  - **Amendment (CDA-375).** `model.select` is refused with `compacting` during Manual Compaction.
  - Allowed during a Manual Compaction: `queue.edit`, `queue.editEnd`, `queue.delete`,
    `queue.dequeue`, `session.list` and `dialog.resolve`. Extension Shortcuts still run.
  - `ControllerActions` and `TuiActions` gain both Actions. `extensions.reload` gets `compacting`
    in `ControllerActions` only, because `TuiActions` does not mirror it.
  - Queuing a Manual Compaction into the running Agent Run, as OpenCode does, was rejected for now.
    Cancelling the run and compacting at once, as Pi does, was rejected, because it loses the work
    of the Coding Task.
- **Quit and signals** (§7.4): `app.quit` is refused with `compacting`, as it is with
  `run_active`. To quit, the person cancels first. A signal aborts the Manual Compaction like a
  cancel. The controller writes the `cancelled` record, and `idle()` waits for it as for a run, so
  the process exits with 130 after the line. `stop()` aborts the compaction, and the controller
  calls `moveOn()` at its end.
- **Frame** (§8.2):
  - While `TuiModel.compaction` is present, the top border shows `⠋ compacting` in blue with a
    turning spinner, in place of `● idle` and `! waiting`.
  - During a Manual Compaction, the TUI draws a temporary row at the end of the Session view,
    `compaction [running, manual] 0:07`, with an `m:ss` timer from `startedAt`. The projection never
    makes this row. The TUI hides it as soon as the Session view holds an entry with the same id,
    so no frame shows both rows.
  - The Session Usage row ends with a context part, such as `context 171k of 200k (86%)`. A `~`
    marks an estimate, as in `context ~20k of 200k (~10%)`. On a narrower terminal the part becomes
    `context 86%`, and then it drops, before any usage field narrows. Without a known Context
    Window, the part shows the tokens only. The percentage is not capped, so a Context Overflow can
    show more than 100%. The part is absent until the Session holds a Model Turn or a compaction.
  - The drop order of the frame does not change.
  - A status row above the Prompt and a gauge in the top border were rejected. The status row adds
    a frame element and repeats the row of an Automatic Compaction. The top border already
    truncates on narrow terminals.
- **Compaction rows** (§8.1, §8.2): each compaction is one Session view entry where it happened.
  Its header follows the `verification` and `run` rows:

  ```text
  compaction [completed, automatic] 171k → 22k tokens · $0.041
    ▸ 9 lines of notes, 4 files read, 3 modified · Ctrl+O shows them

  compaction [failed, automatic] $0.0040
    The summary request failed: 529 overloaded_error.
    Automatic compaction is off for the rest of this Coding Task; Overflow Recovery still runs.

  compaction [completed, overflow recovery] 152k → 19k tokens · $0.037
  compaction [cancelled, manual] $0.0060
  compaction [running, automatic]
  ```

  - The status is `running`, `completed`, `failed` or `cancelled`. A crash redraws `running` as
    `cancelled`.
  - The reason words are `automatic` for `threshold`, `overflow recovery` for `overflow`, and
    `manual` for a Manual Compaction.
  - The token change shows only on `completed`, from `details.contextTokensBefore` and
    `contextTokensAfter`, with `formatTokens`. After a Context Overflow the first number is too
    low, and the row shows it as it is.
  - The cost is the Turn Cost of the compaction's `usage`, with `formatCost`. It shows on every
    outcome with a known cost.
  - A failed row adds the failure message on an indented line. A failed `threshold` row also adds
    the amber line about Automatic Compaction above. A failed `overflow` row does not.
  - A completed row with notes adds the collapsed line in the `meta` tone. "Lines of notes" counts
    the non-empty lines of `details.notes`. A row without `details` has no token change and no
    collapsed line.
  - A running Automatic Compaction has no timer, like `verification [running]`. The top border
    keeps `running · turn n/m`, because Automatic Compaction adds no state.
  - The header has no tone, like the other rows. The collapsed line and the notes are `meta`, and
    the line about Automatic Compaction is `warning`.
- **Cancel and refusals** (§8.6): while a Manual Compaction is shown, every cancel key calls
  `compaction.cancel`, in every mode. "Press again to quit" comes only while neither a run nor a
  Manual Compaction is shown. In the Prompt, the hints are only `Esc cancel compaction`. In the
  queue selection mode, the edit and the Session picker, the cancel-key hint reads
  `cancel compaction` instead of `quit`. A refused `/compact` puts its text back in the Prompt, as
  any refused submission does. The TUI words the new refusals:

  | Refusal | Words |
  | --- | --- |
  | `compacting` on `session.submit` | `A compaction is running; send this again once it ends.` |
  | `compacting` on `queue.sendNow` | `A compaction is running; this Follow-up can start once it ends.` |
  | `compacting` on `session.new` | `A compaction is running; start a new Session once it ends.` |
  | `compacting` on `session.resume` | `A compaction is running; resume a Session once it ends.` |
  | `compacting` on `app.quit` | `A compaction is running; cancel it before quitting.` |
  | `compacting` on `session.compact` | `A compaction is already running.` |
  | `run_active` on `session.compact` | `A Coding Task is running; compact the Session once it ends.` |
  | `focus_too_long` | `The focus text is longer than 2,000 characters.` |
  | `nothing_to_compact` | `There is nothing to compact yet.` |
  | `settled` on `compaction.cancel` | `That compaction had already ended.` |

- **Ctrl+O and hints** (§8.7, §8.8): Ctrl+O, the TUI command `notes.toggle` in the Prompt context
  of both key sets, toggles every compaction row between collapsed and expanded. It is not an
  Action.
  - Expanded, the collapsed line becomes the notes, word for word and indented, then `read: …` and
    `modified: …`, each wrapped.
  - The rows start collapsed as the TUI mounts. The state lasts until the TUI ends, across Session
    switches, and the viewport keeps its place.
  - The hint is `Ctrl+O notes`, or `Ctrl+O hide notes` while the rows are expanded, in the `idle`
    and `prompt` modes. It shows only while the Session view holds a compaction row with notes. It
    is the last hint, so a narrow terminal cuts it first.
  - No key starts a compaction. `/compact [focus]` through Group 2's slash-command router is the
    only way, and during a run the router catches `/compact` before the text becomes a Steer. Ctrl+K
    was rejected: Automatic Compaction covers the usual case, a key cannot carry focus text, and the
    Windows set has few free keys.
  - Expanding one row at a time was rejected, because the Session view has no selection. Rows that
    are always expanded were rejected, because a compaction then takes 20 to 40 rows. One line with
    no notes was rejected, because the person then cannot see what the model kept.
- **The model follows the Session** (§9.5): a model change resolves the Context Window again for
  the next Agent Run (ADR 0013 §4), and `ControllerState.context` follows it.
- **Session Usage** (the CDA-130 item above): Session Usage adds the usage of every compaction,
  whatever its outcome: the `usage` of `compaction_completed` and of the `compaction` record. It
  applies the turn-cost rule, so tokens without a cost make the cost unknown. This holds live and on
  resume (`usageOf` in `packages/coding-agent/src/session-controller.ts`). The naming request stays
  out. The `usage` record of CDA-281 also changes `usageOf`, and the build that merges second adds
  its case.

On 2026-12-09, [CDA-335](https://datn-fit-hcmus.atlassian.net/browse/CDA-335) ([ADR 0014](./0014-slash-commands.md))
amended this record:

- **Slash-command dispatch on `session.submit`** (§7.3): `Session Controller` parses and dispatches
  Slash Commands in a single pass inside `session.submit` after `Extension Hook` `input` and a
  post-hook guard re-check (`stopping`, `transitioning`, `reloading`, `compacting`, `empty_text`).
  During `Manual Compaction`, `session.submit` continues to refuse every submission with
  `compacting` (preserving the 2026-12-08 amendment). `session.submit`'s ok reply adds optional
  `clientAction` (`{ type: "open_picker" }` | `{ type: "confirm_new", count }` |
  `{ type: "confirm_quit", count }`), and its refusal union adds `run_active` (for state-mutating
  built-ins during an active `Agent Run`), `invalid_args` (`{ code: "invalid_args", command,
  message }`), and `ambiguous_command` (`{ code: "ambiguous_command", command, candidates,
  message }` for bare names reserved by cross-extension `:1`/`:2` disambiguation).
- **`Extension Message` record in `Session file`** (§4.2): adds the `schemaVersion: 1` record
  `record: "extension_message"` (`{ occurredAt, extension, customType, content, display, details? }`,
  64 KiB UTF-8 line cap, credential-redacted, buffered before the first `run_started`). On `Resume`
  replay and model requests it projects to a `role: "user"` message carrying `content` only; in the
  `Session view` it is hidden when `display: false` and shown as plain-text `[<extensionId>]` when
  `display: true`.

On 2026-12-16, [CDA-437](https://datn-fit-hcmus.atlassian.net/browse/CDA-437)
([ADR 0015](./0015-skills.md) §4.3, §6.4) amended this record:

- **Unknown `/skill:` refusal on `session.submit`** (§7.3): `session.submit`'s refusal union adds
  `unknown_skill` (`{ code: "unknown_skill", name, message }`) for any submission whose first
  whitespace-delimited token after `/` starts with `skill:` and does not match a registered
  command, refusing immediately (including during an active `Agent Run`, before `Prompt Queue`
  enqueue) and restoring the `Prompt`.
- **`system_prompt` persistence (CDA-635)** (§4.7). Compare before the next Agent Run.
  Update the held record before the first `run_started`, otherwise append on disk with
  `stopSaving()` on I/O error per §4.5.

On 2026-12-17, [CDA-448](https://datn-fit-hcmus.atlassian.net/browse/CDA-448)
([ADR 0016](./0016-settings-manager.md) §3.3, §3.4, §4.1, §4.2) amended this record:

- **Prompt Queue `"all"` delivery modes (`steeringMode`, `followUpMode`)** (§3): when
  `steeringMode === "all"`, `Prompt Queue` drains all consecutive head `Steer`s up to any item
  locked by `editing` (`SteerSource.takeAll?()`), marking all drained items `already_taken` and
  committing each in FIFO order as its own `UserMessage` and `steer_taken` `Run Event` in the same
  tick. When `followUpMode === "all"`, after a `succeeded` `Agent Run`, `Session Controller` drains
  consecutive head `Follow-up`s stopping before `editing` and stopping at `Extension Message`
  boundaries (so an item carrying `extensionMessage` runs as its own single-item `Agent Run`),
  joins their texts with `"\n\n"` as one `Coding Task` objective (`already_started`), and restores
  the whole batch in order via `putBackAll(items)` with `waiting = "failed"` if opening or starting
  the run is refused.
- **`/settings` `ClientAction` and `settings.get` / `settings.update` Actions** (§7.1, §7.3):
  `session.submit` adds `{ type: "open_settings" }` to `ClientAction` for `/settings` (allowed
  during an active `Agent Run`, refused `compacting` during `Manual Compaction`), and `Session
  Controller` adds JSON-only Actions `settings.get` and `settings.update({ key, scope, value |
  null })` (see ADR 0016 §4.2).
- **Startup `defaultModel` slot** (§9.5, **Amendment (CDA-375)**): the Effective Settings'
  `defaultModel` is checked after the resumed Session's selection and before history. A configured
  reference that cannot resolve exits 2 with a value-free or redacted diagnostic.

On 2026-12-17, [CDA-413](https://datn-fit-hcmus.atlassian.net/browse/CDA-413) amended this record:

- **Footer** (§8.2): replaces the Session Usage row and moves model information off the top
  border. See the CDA-379 layout B amendment in §8.2. The Controller mirrors the Model Turn's cache read share of input plus cache reads
  and writes (zero when all three are zero), model reasoning support, Thinking Level and
  Automatic Compaction setting onto `TuiModel.session`. The share is restored from the latest
  saved Model Turn, while Session Usage continues to include other requests. The TUI shows the
  share to one decimal place once the Session has nonzero cache reads or writes.
- **Extension Status row** (§8.2): shows statuses with the existing Extension
  ordering and styling rules. See [ADR 0011 §5.2](./0011-extensions-api.md#52-extension-dialogs-notifications-statuses-and-widgets).

On 2026-12-18, [CDA-452](https://datn-fit-hcmus.atlassian.net/browse/CDA-452)
([ADR 0016](./0016-settings-manager.md) §3.4) amended this record:

- **Follow-up refused notice** (§7.2): when a batch of more than one Follow-up cannot start, the
  notice reads "The next <n> Follow-ups could not start: <message>. They are back at the head of
  the queue."

On 2026-12-21, [Wayfinder: Stage 5 Group 1, Session export and Project trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-465) ([ADR 0019](./0019-session-export.md), [ADR 0020](./0020-project-trust.md)) amended this record:

- **Action `session.export`** (§7.3): `session.export { path?: string }` writes the Session
  Export of the current Session file and replies `{ ok: true, path }`. It refuses with
  `nothing_to_export`, `not_saved`, `invalid_path`, `write_failed` or `stopping`, and it runs during
  an Agent Run and during a Manual Compaction. See ADR 0019 §4.1.
- **Command `coding-agent export`** (§9.6): `coding-agent export <session-id> [--output <file>]
  [--repo-root <dir>] [--worktree <name>]` finds the Session as `coding-agent sessions` does, takes
  no Session lock, and exits 0, 1 or 2. See ADR 0019 §4.2.
- **Action `trust.decide`** (§7.3): `trust.decide { choice }` saves the Project Trust decision and
  runs the `/reload` pipeline. It refuses with `run_active`, `compacting`, `stopping` or
  `write_failed`. See ADR 0020 §7.1.
- **Flags `--trust-project` and `--no-trust-project`** (§9.1): interactive only, for this process,
  never saved, and a usage error together. `--trust-repo-extensions` and `--trust-repo-settings`
  stay as one-resource overrides. See ADR 0020 §2.

On 2026-12-23, [Wayfinder: Stage 5 Group 2, MCP](https://datn-fit-hcmus.atlassian.net/browse/CDA-488) ([ADR 0021](./0021-mcp.md)) amended this record:

- **Flag `--no-mcp`** (§9.1): interactive only, skips `builtin:mcp` before `setup()` without
  affecting independent User Extensions. `--no-extensions` stays scoped to User Extensions. See
  ADR 0021 §7.4.

On 2026-12-27, [CDA-516](https://datn-fit-hcmus.atlassian.net/browse/CDA-516) amended this record:

- **Opening with no model** (§9.5, §4.11): with no candidate, with a saved selection that fails its
  check, or with a `defaultModel` that has no credential, the TUI opens with no model instead of
  exiting 2, so that a person can reach `/login`. An invalid `--model`, a `defaultModel` that has to
  be fixed in its file, and `coding-agent run` keep exit 2.
- **State and refusals** (§7.2, §7.3, §8.2): `session.model` is optional, `no_model` refuses Coding
  Tasks and Manual Compaction, and the model row says how to get a model.

On 2026-12-27, [Wayfinder: Stage 6 Group 3, Crash logs, diagnostics and Telemetry](https://datn-fit-hcmus.atlassian.net/browse/CDA-518) ([ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md)) amended this record:

- **Optional `AssistantMessage.diagnostics` on `assistant_message_completed`** (§4.2, §4.9):
  optional redacted `AssistantMessage.diagnostics` is persisted inside
  `assistant_message_completed` when non-empty. The `assistant_message_completed` line keeps
  `schemaVersion: 1` and `SCHEMA_VERSION` stays `3` (unchanged, so older readers ignore the
  optional field rather than refusing resume), adding `"diagnostics"`, `"timestamp"`, and `"stack"`
  to `STRUCTURAL_KEYS` in `stored-events.ts`, never replayed to Model Providers, and ignored by
  ADR 0019 Session Export. Startup and reload Resource Diagnostic notices remain ephemeral in the
  `Session view` and are never written to the Session file.
- **Interactive signal hang guard and forced exit** (§5.5): a second `SIGINT`/`SIGTERM`/`SIGHUP`
  during interactive startup or graceful shutdown, or a hard **8 s** shutdown deadline, bypasses
  remaining waits and executes synchronous `emergencyTeardown()` + `terminateAll()` +
  `process.exit(130)` (preserving `Session lock` release via `process.on("exit")` and never
  removing a `Worktree`). See ADR 0022 §§1.3, 3.
- **Actions `debug.write` and `bugReport.write`** (§7.3): JSON-only Session Controller Actions with
  no new `Client Action`, allowed during an active Agent Run and during a Manual Compaction, and
  allowed without a saved Session file or selected model. See ADR 0022 §8.2.
- **Standalone CLI `coding-agent bug-report`** (§9): `coding-agent bug-report [--output <file>]
  [--session <id>] [--repo-root <dir>]` writes a local redacted Markdown Bug Report without loading
  Extensions, starting child processes, using the network, or taking a Session lock, exiting `0`,
  `1`, or `2`. See ADR 0022 §8.3.

On 2026-12-29, [CDA-559](https://datn-fit-hcmus.atlassian.net/browse/CDA-559) ([ADR 0013](./0013-context-compaction.md) §10) amended this record:

- **`<user_messages>` in the Compaction Summary** (§2): the summary copies the person's prompts and
  Steers from the replaced part word for word, oldest first, each in a `<message>`, under a budget
  of a quarter of the Context Window. ADR 0013 §10 says how Coding Agent finds them and what it
  leaves out.
- **The whole current prompt** (§2): the limit of 8,000 estimated tokens for `<current_task>` is
  removed, in the Compaction Summary and in the summary request.
- **The instructions of the summary request** (§2): a last paragraph says that Coding Agent keeps
  the person's own messages, so the notes need not repeat them.

On 2026-12-29, [CDA-560](https://datn-fit-hcmus.atlassian.net/browse/CDA-560), recorded in
[ADR 0013](./0013-context-compaction.md) §18, amended this record. An Automatic Compaction can
prune Tool Results instead of sending a summary request. The sections below keep their text, and
this entry changes them:

- **Model-facing wording** (§2): ADR 0013 §18.5 gives the two replacement texts of a Pruned Tool
  Result. §2 keeps its text, because CDA-559 amends it at the same time.
- **Versions** (§4.2, the CDA-372 amendment): a `compaction_completed` `event` line or a
  `compaction` record with outcome `pruned` carries `schemaVersion: 4`. Every other compaction line
  keeps version 2. The pruned line takes its version from a constant of its own. Every writer that
  uses `SCHEMA_VERSION` today, such as the Extension Message line, keeps version 3. The reader's
  `SCHEMA_VERSION` becomes 4, and it accepts versions 1 to 4 in one file. A build that reads only version 3 lists a Session with a prune as newer and refuses its
  resume. A Session that never pruned stays readable by that build.
- **Deriving the Transcript** (§4.6, the 2026-12-08 amendment): the fold applies a `pruned` outcome
  with `applyPruning` at its place in file order, in `transcriptOf` and in `interruptedRunOf`. A
  prune that cannot be applied makes the resume refused as damaged. The latest compaction that the
  fold returns stays the latest summary compaction. The fold also returns where the messages after
  the latest compaction of either form begin, and Context Tokens are measured from there
  (ADR 0013 §18.8).
- **Manual Compaction** (§7.3): `session.compact` never prunes. The reader accepts `pruned` in a
  `compaction` record, so a later manual prune needs no new version.
- **Redraw** (§4.9): a prune adds one compaction row where it happened. Every Tool Call row keeps
  its original output, because the Session view is the person's record.
- **State** (§7.2): `ControllerState.context` is updated after a prune, with `estimated: true`
  until a later Model Turn reports usage. No Session notice reports a prune.
- **Compaction rows** (§8.1, §8.2): the status word `pruned` joins `running`, `completed`,
  `failed` and `cancelled`. A pruned row shows the token change and the two counts, and no cost and
  no notes:

  ```text
  compaction [pruned, automatic] 152k → 111k tokens · 3 failed and 2 long tool results
  ```

  A count of zero is left out. A row without `details` shows only the header. Ctrl+O does not
  change a pruned row.
- **Session Usage** (the CDA-130 item above): a prune adds nothing, because it has no `usage`.

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0025](./0025-rpc-mode.md), [ADR 0026](./0026-one-shot-mode.md), [ADR 0028](./0028-acp-agent.md), [ADR 0029](./0029-live-reasoning.md)) amended this record:

- **Clients** (§7.1): the TUI is no longer the only one. One-shot mode and every program that speaks
  RPC drive a Session Controller too, and each controller has exactly one Client. See ADR 0025 §3.
- **State** (§7.2): `ControllerState` gains `idle`, `run.itemIds`, the open Approval (its ids,
  summary, tool name and arguments, and the text before and after an `edit` or `write`, which is
  never saved) and the Project Trust question with its resources. See ADR 0025 §§5.8, 6.
- **Notices** (§7.2): a Session notice that names a TUI command or flag has a code, so that a Client
  can drop or reword it. See ADR 0025 §6.
- **Refusals** (§7.3): besides its code, each refusal has a sentence for a person, without TUI keys
  or commands. A Client may still use its own words. See ADR 0025 §6.
- **Actions** (§7.3): `run.resolveApproval` takes an optional `decidedBy`, `"user"` (the default) or
  `"policy"`. An Extension Command counts as running until it ends, its failure is reported, and a
  cancel reaches it. ADR 0025 §5.6 lists the Actions that RPC mode exposes.
- **Types** (§8.1): the types for a remote client live in `packages/coding-agent/src/rpc/`, not in a
  package of their own. `tui` keeps its mirror types. See ADR 0025 §5.10.
- **Lock record** (§5.2, §5.8): an optional id of the parent process that started this Coding Agent.
  Processes with the same parent id do not show each other the notice of §5.8. The record keeps
  `schemaVersion: 1`. See ADR 0025 §1.
- **Signals and endings** (§5.5): the new commands cancel, settle, write and release as the
  interactive path does. They also end this way when standard input ends or the reader of standard
  output closes. One-shot mode respects a `SIGHUP` that `nohup` ignores. See ADR 0025 §7.2 and
  ADR 0026 §6.
- **Worktree cleanup** (§6.8): it also runs after a normal end of RPC mode or one-shot mode that was
  started with `--worktree`, and its line goes to standard error. A signal still keeps the Worktree.
  See ADR 0025 §7.2.
- **Reasoning record** (§4.9): it is written now, for each Assistant Message whose readable
  reasoning streamed. It replaces "Reasoning Blocks stay out of the Session view" for readable text.
  See ADR 0029 §5.
- **Flags (CDA-638)** (§9.1). RPC and one-shot modes take the TUI flags except `--resume`
  and `--models`. One-shot adds `--allow` and `--json`. ADR 0028 §1 lists the ACP flags.
  The older “interactive only” convention covers every command except `coding-agent run`.
  It does not apply to `--models`, which requires the interactive TUI.
- **No model** (§9.5): RPC mode opens without one, and refuses a prompt with `no_model`. One-shot
  mode exits 2. A start of the TUI off a terminal still exits 2, and points to `-p`. See ADR 0025 §9
  and ADR 0026 §§1, 6.
- **Resume line** (§9.7): one-shot mode prints it on standard error. See ADR 0026 §4.1.
- **Out of scope** (§11): RPC mode serves one local program over a pipe, so its updates have no
  numbers and there is no reconnect. Clients over a network, background Sessions and `--no-session`
  stay out of scope. See ADR 0025 §§1, 5.7.

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **Actions `packages.list` and `extensions.cancelReload`** (§7.3): adds read-only JSON-only
  `packages.list` (args `{}`, allowed during an active `Agent Run`, refused during `compacting`,
  `reloading`, or `stopping`) and `extensions.cancelReload` (args `{}`, aborts only the
  `PackageManager.resolve()` phase via `AbortSignal` while `reloading`, refusing with `no_reload`
  otherwise). Both are exposed in RPC mode (ADR 0025 §5.6).
- **Flags `--package <source>` and `--offline`** (§9.1): accepted on interactive, One-shot, and RPC
  entry points; rejected on headless `coding-agent run`. See ADR 0030 §§2.4, 3.4, 5.1, 5.2.

On 2026-12-30, [CDA-578](https://datn-fit-hcmus.atlassian.net/browse/CDA-578) amended this record:

- **State** (§7.2): `ControllerState` gains `idle: boolean`, `run.itemIds?: string[]` and
  `extensionCommands?: { id, extensionId, command }[]`.
  - `idle` is true only when nothing runs or is about to start: no Agent Run, no Manual Compaction,
    no Extension Command, no Extension Reload, no wait for MCP Servers before a run (ADR 0025 §8),
    no Virtual Model that is still picking, and no Follow-up that starts next. A Follow-up starts next when Follow-ups are queued and none of the
    reasons of `queue.waiting` holds, for example while the edit of the head Follow-up holds the
    queue after a success. A Follow-up, a `session.submit` or an Extension's message that
    triggers a turn counts too while its run is being prepared, for example while the `input`
    hook runs, a Skill expands or the Credentials File is checked (ADR 0025 §9).
  - `run.itemIds` names the Follow-ups that the run took, in queue order. It is left out for a run
    that `session.submit` opened at once, whose reply carries the `runId`.
  - `extensionCommands` lists the Extension Commands whose handler has not ended, in start order,
    and is left out while none runs. `command` is the name the command was invoked by.
- **Actions** (§7.3): `session.submit` still replies at once for an Extension Command, with
  `{ ok: true, handled: true, commandId }`. When the handler ends, a failure comes first as a
  Session notice, with the text that the Full-screen TUI showed before, and then a state without the
  command. A command that `run.cancel` aborted ends with no notice, because the person stopped it.
  A command that an Extension Reload or `session_shutdown` aborted and that threw counts as failed.
- **`run.cancel` without a run id** (§7.3): `runId` is optional. There is no run id while only an
  Extension Command runs, while the MCP Servers are waited for, while a Virtual Model picks, or
  before `session.submit` has answered.
  - Without `runId`, the cancel stops whatever runs or is about to start. It aborts `ctx.signal` of
    every running Extension Command, cancels the active Agent Run, ends the wait for MCP Servers,
    and the rebuild of the system prompt after it, ends the picking of a Virtual Model, cancels a
    Manual Compaction and stops a Follow-up whose run is being prepared or that
    starts next, for example once the edit of the head Follow-up ends. A `session.submit` or an
    Extension's message whose run is being prepared opens none and replies `failed`. A Follow-up
    whose run did not open goes back to the head of the queue with `waiting: "cancelled"`, as after
    a cancelled run, and no Session notice. A Follow-up whose run an Extension Reload stopped from opening goes
    back with `waiting: "failed"` and the notice of a refused start, because nothing moves the queue
    on after the reload. The reply is `ok` when something was stopped and `settled` when
    nothing was there.
  - With `runId`, the cancel is as before, and it also aborts `ctx.signal` of every running
    Extension Command, so that a command does not start the next run. A `runId` that names a
    settled run still changes nothing.
  - An Extension's `ctx.cancelRun()` is not `run.cancel`: it cancels the active Agent Run and
    aborts no Extension Command, so that a command can cancel a run and go on.
  - A signal (`stop`) also aborts the running Extension Commands.
  - Rejected: a run id for an Extension Command, which would make a Client track two kinds of id.
    Rejected: refusing a cancel without a run id, which would leave a Client no way to stop a
    command that starts no run.

On 2026-12-31, [CDA-624](https://datn-fit-hcmus.atlassian.net/browse/CDA-624) amended this record:

- **Cancel keys** (§8.6): with no run and no Manual Compaction shown, while an Extension Command
  runs, the cancel key sends `run.cancel` without a run id and is no Quit press. The TUI model
  mirrors `extensionCommands`, and the key hint names "cancel command" in place of Quit. Once the
  last command ends, the cancel key is a Quit press again. A cancel that comes after the command
  ended shows "That command had already ended." `run.cancel` without a run id stops whatever runs
  or is about to start (§7.3, CDA-578), so the press also stops a Coding Task that is being
  prepared or a Follow-up about to start. A press that comes just after the last command ended,
  before the TUI saw it end, can stop such a Follow-up, and the queue then waits as cancelled.
  When a command still runs at the very next cancel press, because it has not answered its
  signal, that press is the first Quit press, with "Press again to quit. The command has not
  stopped yet.", so the cancel keys can always quit. The confirmation comes first, so a narrow
  terminal cuts only the reason. At the Prompt the hint names "cancel command" right after "run",
  so an 80-column terminal or a waiting Follow-up does not cut it. The hint names "cancel
  command" only while no run is shown, since with a run the key cancels the run.
- **Compaction cancel** (§8.6): `compaction.cancel` also aborts the signal of every running
  Extension Command, as `run.cancel {runId}` does. The cancel key sends it while a Manual
  Compaction is shown, also when a command started the compaction, and a command that waits for
  the compaction to end would otherwise start an Agent Run after it.

## Considered options

- **A `steer` command that pushes Steers into the Agent Run**, as the proposal named it. A pushed
  Steer has two copies, and edit and delete would need `withdraw` and `replace` commands that can
  lose a race with the turn boundary. A boundary event answered by a reply would add a protocol and
  a timeout to every Model Turn. Rejected for the pull port (§3.2).
- **Telling the model that Steers are waiting.** A count without the content gives it nothing to act
  on, and a note would add text and a Run Event to every Model Turn.
- **Carrying a Steer on `model_turn_started`**, which merges two facts and makes that event change
  the Transcript; and **continuing after a `succeeded` Verification** to take a Steer, which leaves
  runs whose Verification succeeded but which do not settle.
- **Steers left at settlement put back in the Prompt** (Pi's Esc, which loses ids and kinds),
  started whatever the outcome, or dropped. Rejected for head Follow-ups (§3.4).
- **Edit as withdraw-and-resubmit**, which is what `queue.dequeue` already does for every item and
  loses the item's place.
- **The Prompt Queue saved in the Session file** and restored on resume, as OpenCode does with a
  server and a database: a record for every enqueue, edit, delete and take. Discarding without a
  count, as Pi, Codex and Gemini CLI do, suits queues that exist only during a run.
- **Pi-style message entries in the Session file**, which lose Approvals, Verification runs and the
  Steer marker unless each gets its own type, and need timestamps our messages lack; or both shapes
  side by side, which doubles what must be versioned.
- **Pi's folder encoding** (`/a-b/c` and `/a/b-c` collide, and it grows with the path), **UUIDv7
  ids** (short prefixes of Sessions made minutes apart collide), and **a folder inside the
  repository** (it needs an ignore rule and goes with the working tree).
- **Other locks**: a directory lock with an mtime heartbeat (a live holder can lose it after a
  suspend, and every process needs a timer), a kernel lock through `bun:ffi` (experimental, three
  code paths), a presence socket (the socket file survives a crash on POSIX, so it needs the same
  probe), `link` publishing (ReFS, so Dev Drive, has no hard links), and takeover by plain delete
  and create (two reclaimers can both win).
- **`--continue` on a held Session opening the newest free Session or a new one**, which lands the
  person in a Session they did not ask for.
- **For another Coding Agent on the same root**: a confirmation, which blocks an allowed case; a
  per-instance registry, whose dead markers pile up; and an exclusive per-directory lock, which a
  third instance does not see once the first exits.
- **Worktrees inside the repository** (Claude Code's `.claude/worktrees/` shape): `git status` lists
  them, the main checkout's Path Jail contains them, and `grep -r` and `find` walk them. A sibling
  folder writes into a parent folder the person never chose.
- **A Worktree based on the remote default branch after a fetch** (Claude Code's default), and the
  branch names `worktree-<name>` or the bare name, which collides with the person's branches.
- **Claude Code's keep-or-remove prompt at exit**, whose "remove anyway" deletes work; always
  keeping, which piles up empty Worktrees; and testing that the branch tip is still the starting
  commit, which needs that commit stored and keeps a merged branch.
- **Filing a Worktree's Sessions in the repository's folder.** Picking one from the main checkout
  would either move a running process to another Repository Root or only print a command.
- **The TUI deciding** whatever `TuiModel` shows, or **Coding Agent deciding everything**, modes
  included. Rejected for §7.1's split, as Pi shares one `AgentSession` core among its interactive,
  print and RPC modes.
- **`void` handlers** with every answer coming back through the model, which still needs a second
  channel for Actions that finish later; and **the client confirming while the controller discards
  whatever waits**, which lets a stale view discard more than the person agreed to.
- **Starting every process in a new Session and then sending `session.resume`**, which briefly locks
  a throwaway Session that §5.8's notice would show to other terminals.
- **A new Session when `--continue` finds nothing**, as Pi does, and **Pi's picker before any
  Session exists**, which needs a picker that runs without a Session Controller.

**Amendment (CDA-380).** With Extensions enabled, a given model reference whose provider ID is
reserved by a built-in provider or the Models File is still checked before taking a lock or opening
a Worktree: Extension setup cannot change that provider's models. When Extensions are disabled,
given references are also checked at this point. A reference naming an unreserved provider, or a
bare model ID that an Extension could provide, is checked after Extension setup commits; an unknown
provider can therefore still fail after a Worktree has opened. If that setup writes to the Worktree,
the Worktree and branch remain, because successful setup work is not automatically undone when
model selection later fails.

## Consequences

- **Amended records**, each with a dated note:
  - ADR 0001 §7: non-inheritance covers the git commands started for a Worktree (§6.12).
  - ADR 0002 §8: the Transcript an Agent Run starts from, invariants I1 to I4, Closing Tool Results,
    Outcome Notes, `carriedMessages`, the `SteerSource` port, `steer_taken`, a Candidate Completion
    with a Steer waiting, and Run Events as persistent data in the Session file.
  - ADR 0003 §5: the system prompt is built once per Session and stored; its sentences about Coding
    Tasks arriving one at a time, `<task_outcome>` and Steers; and memory as the Session's
    Transcript.
  - ADR 0004 §10: `openAgentRun`'s new fields and ports, twenty Run Event types,
    `transcriptFromRunEvents`, the Google signature rule, the `tui` surface, what Coding Agent owns,
    the interactive command line, and the check of the new names against Pi.
- ADR 0005 is unchanged. Headless passes no Transcript and no `SteerSource`, so its runs start with
  `carriedMessages: 0` and never take a Steer. `events.jsonl` keeps `schemaVersion: 2`: its lines
  gain only payload fields (`carriedMessages`, an Outcome Note on an unsuccessful `run_settled`, and
  a Closing Tool Result on a `tool_call_completed` that had none), and the adapter reads only the
  fields it knows.
- Agent Core gains a config field, two ports, one Run Event and one pure function, and still knows
  nothing of Sessions, locks, files or Worktrees. Coding Agent grows the most: the Session, its
  Prompt Queue, Session file, Session lock and Worktrees, and the Session Controller.
- Groups 2 and 3 work against the Session Controller rather than the TUI. Group 2's router binds
  `/new` and `/resume`; Group 3's keybindings (item 17) replace the key table through `renderTui`;
  Group 3's usage schema ([CDA-127](https://datn-fit-hcmus.atlassian.net/browse/CDA-127)) reaches
  the Session file on `model_turn_completed` and `run_settled`.
- The build tickets are cut into [Build Stage 1: multi-prompt conversation and session
  resume](https://datn-fit-hcmus.atlassian.net/browse/CDA-146) from this record.
- Costs accepted: a Session file that grows with every Run Event and is never trimmed; liveness
  judged from PIDs and boot times rather than an OS lock, with a reused PID that needs a person to
  delete a file; a removal guard that can make an opener wait; Worktrees and locks that a crash
  leaves behind with no sweep; and Follow-ups that a Quit, a signal or a crash discards.
