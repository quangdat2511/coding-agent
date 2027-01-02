# Agent Core

The Agent Core context describes the controlled lifecycle that turns one requested code change
into actions and evidence.

## Language

**Coding Task**:
A natural-language objective to inspect or change one selected code repository.
_Avoid_: Prompt, chat, job

**Agent Run**:
The in-memory lifecycle that executes exactly one Coding Task. A Session holds many Agent Runs.
_Avoid_: Session, conversation, Agent Session

**Transcript**:
The ordered messages the model is given: each Coding Task, the model's completed Assistant
Messages, Tool Results, Verification feedback, points sent back by the Advisor, Steers, Outcome Notes and Compaction Summaries. An
Agent Run starts from a given Transcript and extends it, and a Compaction replaces its older part.
_Avoid_: History, context (the whole model request), conversation, chat log

**Model Turn**:
One model request and streamed response together with the resolution of every Tool Call produced
by that response.
_Avoid_: Message, prompt, loop iteration

**Turn Usage**:
The tokens and cost of exactly one Model Turn.
_Avoid_: Turn tokens, message usage, Usage Totals (all of an Agent Run's)

**Steer**:
A message the person sends to the running Coding Task. The Agent Run takes it just before a Model
Turn and appends it to the Transcript.
_Avoid_: Interrupt, injection, mid-task prompt

**Agent State**:
The authoritative current snapshot of an Agent Run, including its lifecycle, Transcript,
active work, and outcome.
_Avoid_: Runtime state, UI state, event log

**Run Event**:
An ordered observation that a committed change occurred within an Agent Run.
_Avoid_: Provider event, UI event, replay command

**Candidate Completion**:
A model response with no Tool Calls that proposes the Coding Task is finished but has not yet
passed Verification.
_Avoid_: Final answer, successful result

**Agent Result**:
The single terminal outcome of an Agent Run, including its completion status and supporting
evidence or failure reason.
_Avoid_: Exit code, final message, summary

**Advisor**:
A model the person chooses to review the result of an Agent Run. Its opinion is separate from
the evidence gathered by Verification.
_Avoid_: Reviewer, judge, critic, Verification

**Advisor Review**:
The single review the Advisor can give after Verification succeeds and before the Agent Run
ends. It approves the result or requests changes and can send the working model back once.
_Avoid_: Verification, code review, second opinion

**Usage Totals**:
The cumulative tokens and cost incurred across all Model Turns, Compactions and the Advisor Review of an Agent Run, carried on Agent State and the Agent Result.
_Avoid_: Run usage, total tokens, Session Usage (a Session's, across its Agent Runs)

**Outcome Note**:
The message added to the Transcript when an Agent Run settles without success or a crash cuts it off,
telling the model how that Coding Task ended.
_Avoid_: System message, interruption marker, status message

**Compaction**:
Making a Transcript smaller so that later model requests fit the Context Window, in one of two
forms. A summary compaction replaces the messages before the Cut Point with one Compaction Summary.
A Tool Result Pruning replaces the content of chosen Tool Results and keeps every message.
_Avoid_: Summarization, truncation, memory

**Tool Result Pruning**:
The form of Compaction that replaces the content of chosen Tool Results that the model already
answered with shorter text. The Tool Call and its Tool Result stay.
_Avoid_: Pruning (alone, for a summary compaction), clearing, tool result truncation

**Pruned Tool Result**:
A Tool Result whose content a Tool Result Pruning replaced.
_Avoid_: Cleared result, cut result

**Protected Messages**:
The messages from the Protected Start on, which a Tool Result Pruning never changes: from the Cut
Point that a summary compaction would choose, or from the second-newest Assistant Message, whichever
comes first.
_Avoid_: Protected tail, recent turns

**Pruning Goal**:
The Context Tokens that a Tool Result Pruning must reach to stand in for the summary request: 80% of
the Compaction Threshold, rounded down.
_Avoid_: Prune target, clear_at_least

**Compaction Summary**:
The user message, normally written by the model, that stands in for the messages a Compaction
replaced.
_Avoid_: Summary (alone), checkpoint, recap

**Cut Point**:
The first message a Compaction keeps. Every message before it is replaced.
_Avoid_: Boundary, split point, first kept entry

**Kept Messages**:
The messages from the Cut Point on. A summary compaction keeps their text, Tool Calls and Tool Results word
for word, and empties the Reasoning Blocks of Claude models.
_Avoid_: Kept tail, recent history

**Overflow Recovery**:
Compacting the Transcript and running a Model Turn again, once, after that Model Turn ends in a
Context Overflow.
_Avoid_: Retry (alone), auto-retry, reactive compaction, recoverable failure (a Run Limits counter of
failed Tool Calls)

**Run Limits**:
The bounded runtime constraints (model turns, tool calls, active execution duration, cumulative cost, and consecutive recoverable failures) enforced on an Agent Run to guarantee termination.
_Avoid_: Quotas, timeouts, guardrails

**Repository Root**:
The canonical directory of the selected code repository, to which every filesystem action of a tool is confined.
_Avoid_: cwd, workspace, project dir

**Path Jail**:
The rule that accepts a model-supplied path only when it stays inside the Repository Root and passes through no symbolic link.
_Avoid_: Sandbox, chroot

**Tool Call**:
A model request to invoke one controlled agent capability.
_Avoid_: Function call, command

**Approval**:
The recorded decision that allows or rejects a proposed mutating action before it executes, made by the Client under the `ask` Approval Policy (by asking a person or by a rule of its own) or by the policy itself under `auto-approve`.
_Avoid_: Confirmation, permission flag

**Approval Policy**:
The rule set determining whether a proposed mutating action waits for the Client's answer or executes automatically.
_Avoid_: Permission mode, security level, bypass flag

**Schema Validation**:
Checking model-supplied tool arguments against a declared parameter schema before invocation. This is distinct from post-change Verification.
_Avoid_: Verification, testing

**Tool Result**:
The normalized outcome returned to the model and runtime after a Tool Call executes, is rejected, or fails.
_Avoid_: Command output, execution response

**Closing Tool Result**:
The Tool Result recorded for a Tool Call that ends without a result of its own (skipped, stopped while running, or cut off by a crash), so every Tool Call in the Transcript has a Tool Result.
_Avoid_: Synthetic result, fake result, placeholder

**Output Budget**:
The 40 KiB of UTF-8 that bounds a Tool Result's content, keeping the start and the end of longer output around a truncation marker.
_Avoid_: Output limit, truncation size, max output

**Tool Progress**:
The latest tail of a running Tool Call's output, with the size of all its output so far when the tool counts it, delivered to observers at a bounded size and rate; each update replaces the previous one.
_Avoid_: Progress message, partial result, streaming output

**Verification**:
Evidence gathered after a change to determine whether the Coding Task's result is valid.
_Avoid_: Testing, validation

**Verification Policy**:
The injected rule set that evaluates a Candidate Completion and decides whether the Agent Run succeeds, continues with feedback, or fails. A Verification run ended by Cancellation is reported as cancelled rather than decided.
_Avoid_: Test runner, evaluation script, completion validator

**Verification Runner**:
The execution adapter responsible for launching and supervising verification commands in the workspace environment and returning a discriminated runner result.
_Avoid_: Test runner, shell executor, subshell, CI runner

**Verification Evidence**:
Structured observations (such as command execution records, exit codes, and output payloads) gathered during Verification to substantiate task completion.
_Avoid_: Test logs, proof, verification data

**Project Instructions**:
Repository-level guidance documents (such as `AGENTS.md`) packaged into the system prompt that every Agent Run of a Session is given, to guide model behavior.
_Avoid_: System prompt, context file, rules

**Scratchpad**:
A temporary in-repository workspace or file (such as `.scratch/`) used by the agent for planning and intermediate notes.
_Avoid_: Memory, workspace cache, draft directory

**Cancellation**:
The commanded termination of an Agent Run from any nonterminal state, which halts further execution, signals active adapters, and quiesces before settling.
_Avoid_: Abort, stop, kill, interruption

**Quiescence**:
The state where all in-flight asynchronous effects (model streaming, tool execution, or verification) have completely finished, aborted, or timed out before terminal settlement.
_Avoid_: Inactivity, idle, drain

**Cancellation Grace Period**:
The time window an Agent Run allows active effects to quiesce after cancellation before forcefully settling as failed with `CANCELLATION_TIMEOUT`.
_Avoid_: Cancellation timeout, abort window, grace delay

**Skipped Tool Call**:
An unstarted queued Tool Call that is terminated with reason `CANCELLED` (or failure code) without executing because the Agent Run is terminating. It gets a Closing Tool Result.
_Avoid_: Cancelled call, dropped call, abandoned call
