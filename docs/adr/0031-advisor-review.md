# Advisor Review

Accepted on 2027-01-02 (CDA-636, clarified by CDA-646). Verification supplies evidence.
A person can also choose an Advisor to give an opinion on the result. One review limits cost
and avoids a loop between models that disagree.

## When to review

Agent Core checks after Verification of a Candidate Completion returns `succeeded` and before
settling the Agent Run. Neither a command nor the working model triggers a review. Require a
configured Advisor, no earlier review in this run and a changed repository.

Only when configured, fingerprint the repository at run start using the current commit, changed
and untracked file list and a hash of their contents. Require `workspaceChanged` first. A
successful `edit` or `write` then suffices. Otherwise compare the current fingerprint with the
original and always show the reason for skipping an unchanged repository. Outside Git or if Git
fails, rely on `workspaceChanged` alone.

This avoids paying for read-only shell and MCP calls that set the flag. The comparison misses
changes confined to ignored files or outside the repository. Another Session, a person's own
edits or a commit alone may trigger an unnecessary review.

## Request and verdict

Coding Agent implements a port owned by Agent Core (ADR 0004 §3). The Verification Policy stays
independent. Coding Agent makes one tool-free Model Interaction directly, without an Extension,
`callModel` or Anthropic's server-side advisor tool. Include the Coding Task, this Agent Run's
messages and Tool Results, final answer and Verification result. Shorten older Tool Results
first. Fail the review if it still exceeds the Context Window. Ask the Advisor to say when
evidence is insufficient.

The answer gives a verdict and a list of points.

- **Approved.** The Agent Run succeeds.
- **Changes requested.** Check room for another Model Turn before appending anything. Without
  room, show the points and succeed. Otherwise append one message attributed to the Advisor at
  the end of the Transcript. Tell the working model the points are an opinion, to fix valid
  issues and explain each omission. Continue work under ordinary Run Limits and verify again.
  There is no second review.

Appending preserves the Request Prefix. The review itself is outside the Model Turns and is
never replayed by Cache Warming.

## Failure, limits and accounting

A network error, missing credential, unreadable answer, oversized input or Run Limit during
review ends only the review. The Agent Run succeeds with a notice explaining why it went
unreviewed. This is the exception to ADR 0002 §4. Even duration exhaustion here commits no
`runtime_limit_reached` and causes no `LIMIT_EXCEEDED`. Once work resumes, that failure is
possible again. Cancellation during review cancels the Agent Run with the normal Cancellation
Grace Period. A Steer follows the Verification rule.

Charge duration and cost against their limits, leaving `maxModelTurns` unchanged. Price the
Advisor Review separately with its own Model Cost and include it once in Usage Totals and
Session Usage. Missing or incomplete Usage makes cost unknown. Track Subscription Login backing
for the `(sub)` and `(part sub)` marks.

## Configuration

| Key or flag | Where | Meaning |
| --- | --- | --- |
| `advisor.model` | Global Settings File only | A full Model Reference. Not set means off |
| `advisor.thinkingLevel` | Global Settings File only | Optional |
| `--advisor` | `coding-agent run` only | A full Model Reference. Not given means off |
| `--advisor-thinking` | `coding-agent run` only | Optional, only with `--advisor` |

The TUI, one-shot mode, RPC mode and ACP use the settings. Even a trusted repository cannot
choose where to send code or spend the person's money. Changes in `/settings` apply next run.
There is no `/advisor` command. Any physical Available Model qualifies, including the working
model itself. Refuse Virtual Models. In a Session, an unknown or unavailable Advisor fails only
the review. Adjust an unsupported Thinking Level as for model selection.

`coding-agent run` ignores both settings. An unknown model, missing credential or unsupported
level exits 2 before opening a run. TerminalBench defaults to no Advisor for comparability.
Measure its effect in a separate job (ADR 0005).

## Observation and persistence

Emit Run Events for a started, completed or skipped Advisor Review. Completion carries outcome,
points, model and Usage. Extensions only observe via `run_event`. RPC conveys the same information
through Run Events.

- During review the TUI status line names the Advisor model. The Session view then shows verdict,
  points, tokens and cost, or one line explaining a skip or failure. Show cost per model at run
  end. Keep the Footer layout and include the Advisor in its total.
- Save reviews, failures and skips for Resume and Session Export. Only points actually sent back
  enter the working model's history. Use version 5 for that line so earlier builds refuse an
  incomplete Transcript. Other lines use the lowest readable version (ADR 0009 §4.2).
- One-shot mode keeps the answer on stdout and sends verdict, points and cost to stderr. With
  `--json`, include the review in Session log entries and its cost in `result`.
- ACP shows verdict and points as thread text on first display and reopen, with inclusive costs.
- `run.json` records the Advisor model and price. `result.json` records verdict and separate
  Advisor cost. Its token totals and `costUsd` cover both models.
