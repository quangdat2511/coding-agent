# Pi compaction research

## Snapshot and scope

Research snapshot: **2026-12-07**. The Pi commit used here is
[`00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88`](https://github.com/earendil-works/pi/commit/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88),
the `main` commit titled `docs(chord): what a worker runs cites no private decision numbers; the
feature map names the directory (ERNDL-1548)`, dated 2026-12-07. Package metadata at this commit
reports version `1.8.0` for `pi-coding-agent`
([`package.json`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/package.json#L2-L3)).

This note uses only Pi's source, tests and in-repository documentation. Nothing was run. It feeds
four decision tickets of the Wayfinder map
[CDA-286](https://datn-fit-hcmus.atlassian.net/browse/CDA-286):

- [CDA-290](https://datn-fit-hcmus.atlassian.net/browse/CDA-290): where compaction lives.
- [CDA-291](https://datn-fit-hcmus.atlassian.net/browse/CDA-291): the start of compaction, with
  overflow and `length` recovery.
- [CDA-292](https://datn-fit-hcmus.atlassian.net/browse/CDA-292): the Cut Point and the summary
  request.
- [CDA-293](https://datn-fit-hcmus.atlassian.net/browse/CDA-293): how compaction is stored in the
  Session file.

It decides none of them.

Terms used in this note:

- **Compaction** is Pi's way to shrink the model context. Pi asks a model to summarize older
  messages, stores the summary in the session, and sends the summary instead of those messages.
- A **Pi session** is Pi's conversation, kept as a JSONL file of **entries**. Each entry has an
  `id` and a `parentId`, so the entries form a tree. The **branch** is the path from the root to
  the current leaf. The earlier note [Pi session files](pi-session-files.md) describes the format.
- The **projection** is the list of messages Pi sends to the model, rebuilt from the branch. It
  starts at the latest compaction and applies `context_edit` entries.
- The **Cut Point** is the first entry that compaction keeps as it is. Entries before it are
  summarized. The entries from the Cut Point to the end are the **kept tail**.
- A **user-message span** is a user message and every turn after it until the next user message.
  Pi's code calls it a "turn". This note says "span" so that "turn" keeps meaning one model request.
- A **low-level run** is one call of agent-core's `runLoop`, from `agent_start` to `agent_end`.
  Pi's `AgentSession` can start several low-level runs for one prompt, for example to retry.

Pi's separate `pi-durable` package has its own compaction
([`compaction.ts`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/src/harness/compaction.ts)). The CLI does not use it, and
this note does not cover it.

## Question

How does Pi compact a session, at `earendil-works/pi` commit `00ba0b0`? Cover every trigger: the
check before a new prompt, the check between turns in `prepareNextTurn`, the recovery after a
context overflow or an early `length` stop, and `/compact [instructions]`. Say how each trigger
meets the steering and follow-up queues. Cover how Pi measures the context tokens (the last
assistant message's usage, an estimate, or both), the `reserveTokens` and `keepRecentTokens`
defaults, the cut point rules, split user-message spans, and repeated compaction. Cover the summary
request: prompt text, message serialization, dropped thinking, the 2,000-character cut of tool
results, output cap, model, cache writes, abort, failure, and usage. Cover the file lists in
`details`, the `CompactionEntry`, how the model context is rebuilt from it, and how the
interactive, print and RPC modes show a compaction.

## Short answer

- **Where it lives.** All compaction logic is in the coding agent, not in agent-core. Pure
  functions in `core/compaction/` prepare the cut and call the model. `AgentSession` picks the
  moment and writes the entry. Agent-core only offers the `prepareNextTurn` hook, which the
  coding agent fills with its between-turn check.
- **Threshold.** The rule is `contextTokens > contextWindow - reserveTokens`. The defaults are
  `reserveTokens = 16384` and `keepRecentTokens = 20000`. Both can be set per model.
- **Measuring.** Pi uses both sources. It takes the last valid assistant message's provider usage
  and adds a characters-divided-by-4 estimate for every message after it. Without usable usage,
  or after a later `context_edit` or compaction makes that usage stale, it uses a pure estimate.
- **Four triggers.** (1) Before a new prompt, on the last assistant message, aborted ones
  included. (2) Between turns, in `prepareNextTurn`, before the next model request of a running
  low-level run. (3) After the low-level run ends: a context-overflow error or an early `length`
  stop omits the failed attempt, compacts, and retries once. A silent overflow or a crossed
  threshold compacts without a retry. (4) `/compact [instructions]` aborts the current run and
  compacts at once. Extensions can also supply a compaction.
- **Queues.** No compaction summarizes a waiting steer or follow-up. The between-turn check runs
  before the queued message is appended, and agent-core polls steering again after it. If a queue
  holds anything after a post-run compaction, Pi continues the run. `/compact` aborts the run
  but leaves both queues, so their items wait for the next prompt. While a compaction runs, the
  interactive mode holds typed input in a third queue and sends it on `compaction_end`.
- **Cut Point.** Pi walks back from the newest entry and adds estimated tokens until it reaches
  `keepRecentTokens`. It cuts at the nearest user, assistant, bash, custom or summary message,
  never at a tool result. If one user-message span is larger than the budget, Pi cuts inside it and
  writes a second summary of the span's start. A repeated compaction summarizes the previous kept
  tail again and updates the previous summary.
- **Summary request.** One user message holds the conversation as tagged text (`[User]:`,
  `[Assistant]:`, `[Assistant tool calls]:`, `[Tool result]:`) and a fixed format with Goal,
  Constraints, Progress, Key Decisions, Next Steps and Critical Context. Thinking is dropped. Each
  tool result is cut to 2,000 characters. The request goes to the session's model at its thinking
  level. It has no output cap of its own, writes nothing to the prompt cache, and uses the normal
  retry policy. A `length` stop, an error or a tool call fails the compaction.
- **Stored entry.** A `compaction` entry holds `summary`, `firstKeptEntryId`, `tokensBefore`,
  `details` (`readFiles` and `modifiedFiles` by default), `usage`, `fromHook` and a copy of the
  current system message. The model context becomes the system message, the summary as a user
  message, the kept tail, then everything after the entry.
- **Modes.** The interactive mode shows a spinner, then clears and redraws the chat with a
  collapsible `[compaction]` block and a cost line. JSON print mode and RPC stream
  `compaction_start` and `compaction_end` events. Text print mode shows nothing. RPC also has
  `compact` and `set_auto_compaction` commands.

## Findings

### 1. Where the code lives

`compaction.ts` calls itself "pure functions for compaction logic" and leaves I/O to the session
([header](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L1-L6)). `AgentSession` lists
"Compaction (manual and auto)" among its jobs
([header](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L9)). It holds two abort controllers, one for
manual and one for automatic compaction, and a flag for the one overflow retry
([state](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L458-L461)).

Agent-core has no compaction code. It has an optional `prepareNextTurn` hook. If the loop goes
on after `turn_end`, it calls the hook just before the next turn
([type doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/src/types.ts#L273-L280)). `AgentSession` installs its between-turn check in
that hook ([`_installAgentNextTurnRefresh`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L985-L1019)).
Every other trigger runs in `AgentSession` outside the low-level run.

### 2. How Pi measures the context tokens

Pi has three measures:

- **Provider usage.** `calculateContextTokens` returns `totalTokens`, or else the sum of input,
  output, cache read and cache write
  ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L140-L142)). Usage of an aborted
  or error message, or with a zero total, does not count
  ([`getAssistantUsage`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L148-L161)).
- **Estimate.** `estimateTokens` divides a character count by 4 and rounds up. It counts text,
  thinking, tool-call names and JSON arguments, tool results, bash output and summaries. An image
  counts as 4,800 characters. The code comment calls this conservative
  ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L276-L351)).
- **Both.** `estimateContextTokens` takes the last valid usage and adds an estimate for every
  message after it. With no valid usage it estimates every message
  ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L196-L224)).
  `estimateProjectedContextTokens` does the same on the projection. If a `context_edit` or
  `compaction` entry lies after the message that carried the usage, it uses a pure estimate.
  That usage described a context that no longer exists
  ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L227-L262)).

Which measure a check uses depends on the trigger (§4). The between-turn check uses the projected
measure. The post-run and pre-prompt checks normally use the assistant message's own usage. If the
projection holds context edits, or the message is an error or has zero usage, they estimate
([case 3](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3267-L3301)).

Two guards stop stale usage from starting a second compaction at once. `_checkCompaction` ignores
an assistant message older than the latest compaction
([guard](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3185-L3193)). In the error fallback, usage
from a kept message older than the compaction makes the check return early
([guard](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3277-L3295)). The footer shows the context
size as unknown until an assistant message after the latest compaction reports usage
([`getContextUsage`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L4454-L4497)).

### 3. Settings and the threshold

`shouldCompact` is true for an enabled compaction with
`contextTokens > contextWindow - reserveTokens`
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L267-L270)). The defaults are
`enabled: true`, `reserveTokens: 16384` and `keepRecentTokens: 20000`
([settings defaults](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/settings-defaults.ts#L9-L13),
[`DEFAULT_COMPACTION_SETTINGS`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L126-L130)).
`reserveTokens` only sets the start point. It does not size the summary request
([doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L29-L35)).

Both token settings can be overridden per model under `compaction.modelOverrides`, keyed
`provider/modelId`. Each value falls back on its own: model override, then the ordinary setting,
then the default. Reading a negative or non-integer value throws an error
([`getCompactionTokenSetting`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/settings-manager.ts#L862-L888),
[doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L417-L463)). `enabled` is global. With it off, only
`/compact` compacts.

The context window comes from the model that produced the checked message. If that message came
from a different model than the current one, Pi skips the overflow checks but still runs the
threshold check
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3175-L3183)).

### 4. Triggers

#### 4.1 Before a new prompt

`_startRun` marks the run active and then calls `_prepareRun`. `_prepareRun` first calls
`_checkCompaction(lastAssistant, false)` on the last assistant message in the agent state
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L2033-L2039)). The `false` means an aborted
message is checked too, so a response the person cancelled can still start a compaction
([parameter](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3164-L3173)). The return value is
ignored: the new prompt is the next request, so Pi never calls `agent.continue()` here. If the
check chose an overflow retry, `_startRun` clears the failed response, because "the new prompt
replaces it" ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L1998-L1999)). The regression
test `pre-prompt-compaction-no-continue` checks this: `compaction_end` reports `willRetry: true`,
yet `continue` is never called and the model gets one request
([test](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/test/suite/regressions/pre-prompt-compaction-no-continue.test.ts#L26-L74)).

#### 4.2 Between turns (`prepareNextTurn`)

The inner loop of `runLoop` calls `prepareNextTurn` before every model request except the first,
whenever the loop goes on: for more tool calls, a steer, a follow-up or an extension's
`continue` ([loop](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/src/agent-loop.ts#L192-L217)). `AgentSession`'s hook calls
`_compactBeforeNextAssistantResponse`. It builds the projection and measures it. If the estimate
crosses the threshold, it runs `_runAutoCompaction("threshold", false)` and returns the rebuilt
messages ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L853-L872)). A virtual model is
checked later, in `prepareRequest`, against the model the request is routed to
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L922-L928)).

If a tool batch ends the run (`terminate`) and no queued message needs an answer, the loop stops.
The check then does not run ([doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L37),
[loop](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/src/agent-loop.ts#L276-L281)). A `length` stop with tool calls fails every call
with a synthetic result. The loop goes on as after any tool batch. So this stop reaches the
between-turn check, not the post-run recovery ([loop](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/src/agent-loop.ts#L272-L287),
[doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L39)).

#### 4.3 After the run: overflow and early `length` stop

A context-overflow error ends the low-level run at once, because every `error` stop does
([loop](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/src/agent-loop.ts#L254-L265)). After `agent_end`, `_startRun` loops on
`_handlePostAgentRun` and calls `agent.continue()` whenever it returns true
([loop](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L2003-L2014)). `_handlePostAgentRun` tries the
ordinary retry first. Overflow is not retryable there, so it falls through to
`_checkCompaction(message)` ([post-run](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L2086-L2122),
[`_isRetryableError`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3935-L3939)).

`_checkCompaction` sorts the final assistant message into three cases
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3147-L3303)):

1. **Overflow with retry.** The message is an `error` that matches a provider's overflow text, or
   a recoverable `length` stop. `isContextOverflow` matches error patterns for many providers. It
   also flags a `length` stop with zero output whose input fills 99% of the window
   ([`isContextOverflow`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/utils/overflow.ts#L147-L180)). An **early `length` stop**
   is one whose output is below the model's `maxTokens`, before any clamping
   ([`isRecoverableLength`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/utils/overflow.ts#L183-L191)). Pi then sets the one-retry
   flag. It writes `context_edit` entries that omit the failed assistant message and its tool
   results from the projection
   ([`_omitRecoveryAttempt`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L1330-L1363)). Then it
   runs `_runAutoCompaction("overflow", true)`. On success it returns true, so `_startRun`
   calls `agent.continue()`. The last projected message is now not an assistant message, so the
   retry is a fresh continuation of the same prompt.
2. **Overflow without retry.** A response that ended with `stop` but whose input was larger than
   the window ("silent overflow") is compacted with reason `overflow` and kept. A completed answer
   cannot be continued, so there is no retry.
3. **Threshold.** Otherwise Pi measures the context (§2) and compacts with reason `threshold` when
   it crosses the line.

Pi tries the retry once. If a second overflow or early `length` stop follows, Pi emits a failed
`compaction_end` that says "recovery failed after one compact-and-retry attempt" and stops
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3237-L3257)). Two events reset the flag:
the start of a user message, and the end of an assistant message without `error` or `length`
([resets](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L1209-L1210),
[resets](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L1262-L1266)).

The doc gives the order: persist the final response, `turn_end`, `agent_end`, the omission edits,
`session_before_compact` and the compaction, then the retry as a fresh run. If recovery
compaction fails or is cancelled, the omission edits stay, no compaction is written and no retry
happens ([doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L85-L98)).

#### 4.4 `/compact [instructions]`

The interactive mode reads `/compact` and passes any text after it as custom instructions
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3551-L3556),
[handler](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L7433-L7441)). RPC has a
`compact` command with an optional `customInstructions`
([RPC](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L548-L559)). Both call `AgentSession.compact()`.

`compact()` first calls `abort()`, which aborts the run, any retry and any other compaction, and
waits for idle. It never retries or continues the aborted turn
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L2972-L3131),
[`abort`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L2664-L2674)). If the last entry is a
compaction, it throws "Already compacted". If nothing lies before the Cut Point, it throws
"Nothing to compact (session too small)". The instructions are appended to the prompt as
`Additional focus: <instructions>` ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L716-L719)).
Automatic compaction never passes instructions.

#### 4.5 Extensions

Before every compaction Pi emits `session_before_compact` with the preparation, the branch, the
instructions, the reason and `willRetry`. A handler can cancel it or return its own summary,
which Pi stores with `fromHook: true`. After success Pi emits `session_compact`, and after a
failure or abort `session_compact_failed`
([doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L293-L383),
[auto path](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3342-L3362)). Extension boundary hooks at
`turn_end` and `agent_before_settle` can also append a compaction draft. Pi recomputes its
`tokensBefore` and writes it with `fromHook: true`
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L1052-L1065)).

### 5. How each trigger meets the steering and follow-up queues

The earlier note [Pi steering and follow-up](pi-steering-and-follow-up.md) describes the queues:
two arrays in agent-core's `Agent`, a text mirror in `AgentSession`, and a third interactive queue
used during compaction.

| Trigger | What waits in the queues | What happens to it |
| --- | --- | --- |
| Before a new prompt | The run is already marked active (`isStreaming`), so a prompt sent during this compaction is queued as a steer or follow-up | The run's first steering poll appends a steer after the new prompt. Follow-ups wait for the end of the run |
| Between turns | At most one steer, polled after `turn_end`. Or a follow-up, polled at the point where the loop stops otherwise. Neither is appended yet | The compaction cannot summarize them. With no steer polled yet, the loop polls again after `prepareNextTurn` to catch one typed during compaction. Then the messages are appended after the new summary and kept tail |
| After the run | Both queues were drained before `agent_end`. New items can arrive during the compaction | Threshold: `_runAutoCompaction` returns `hasQueuedMessages()`, so Pi continues once to deliver them. Overflow retry: the continuation's first poll adds a steer to the retry request. After a failed or cancelled compaction, a non-empty queue still makes Pi continue |
| `/compact` | The items queued at that moment | `abort()` does not clear the queues and the post-run loop stops on abort, so the items wait for the next prompt |

Sources: [catch-up poll](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/src/agent-loop.ts#L210-L216),
[append after preparation](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/src/agent-loop.ts#L219-L226),
[follow-up poll](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/src/agent-loop.ts#L310-L317),
[queue check after auto compaction](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3423-L3429),
[post-run fallback](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L2116-L2121),
[`Agent.continue`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/src/agent.ts#L393-L420),
[queueing while active](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L2224-L2247).
The test `should resume after threshold compaction when only agent-level queued messages exist`
covers the post-run case
([test](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/test/agent-session-auto-compaction-queue.test.ts#L59-L133)).

While a manual compaction runs, `AgentSession.prompt()` throws "Cannot submit a prompt while
compaction is in progress" ([guard](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L2218-L2222)). The
RPC regression test #7150 checks this
([test](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/test/suite/regressions/7150-rpc-prompt-during-compaction.test.ts#L15)).
An automatic compaction runs inside an active run, so prompts are queued instead.

The interactive mode adds its own layer. While `isCompacting` is true, Enter and the follow-up key
push `{ text, mode }` into `compactionQueuedMessages` and show "Queued message for after
compaction". Extension commands still run at once
([Enter](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3608-L3618),
[follow-up key](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L4805-L4814),
[`queueCompactionMessage`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L5093-L5099)).
On every `compaction_end` it flushes them. With `willRetry` it queues each one as a steer or
follow-up for the retry. Otherwise it sends the first non-command message as a prompt and queues
the rest. In an idle session that prompt starts a run. In a run that is still going, the prompt
joins its queue
([`flushCompactionQueue`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L5111-L5188)).
The queue display and Alt+Up clear include this third queue
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L5013-L5047)).

### 6. The Cut Point

If the last entry is already a compaction, `prepareCompaction` returns nothing. Otherwise it
builds the projection and finds the previous compaction. It measures `tokensBefore` with the
projected measure of §2. Then it finds the Cut Point between the previous kept boundary and the
end ([`prepareCompaction`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L861-L925)).

**Rules.** A valid Cut Point is an entry whose messages include a user, assistant,
`bashExecution`, custom, branch-summary or compaction-summary message. A tool result never is,
because it must stay with its tool call. A compaction entry is skipped
([`isCutPointMessage`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L353-L366),
[doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L128-L136)). Pi walks back from the newest entry and
adds each entry's estimate. When the sum reaches `keepRecentTokens`, it picks the nearest valid
Cut Point at or after that entry. If no candidate follows, it picks the last one, so trailing tool
results that exceed the budget alone still keep their assistant message. It then moves the cut
back over metadata entries that add nothing to the context
([`findProjectedCutPoint`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L791-L859)).
Cutting at an assistant message keeps its tool results, since they follow it.

**Recovery suffix.** Sometimes the entries after the cut are only an omitted assistant attempt
and its omission edits. Pi then moves the cut one step later. So an over-budget input that caused
the overflow can be summarized while the failed attempt stays omitted. A replacement edit, plain
metadata or a new custom message does not move the cut
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L820-L845),
[doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L138)).

**Split user-message span.** A span starts with a user, `bashExecution`, custom or summary message
([`isTurnStartMessage`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L368-L381)). When the
Cut Point is an assistant message, Pi finds the span start before it. Messages before that start
are `messagesToSummarize`. Messages from the span start to the cut are `turnPrefixMessages`
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L892-L901),
[doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L100-L126)). `compact()` then makes two requests: the
history summary (or the previous summary, or "No prior history.") and a span-prefix summary with
its own prompt. It joins them as
`<history>\n\n---\n\n**Turn Context (split turn):**\n\n<prefix>` and adds the two usages
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L982-L1021)).

**Repeated compaction.** The projection already starts with the latest compaction and its kept
tail. Pi starts the new range just after that compaction entry, so the previous kept tail is
summarized again. It passes the previous summary as `previousSummary`, which selects the update
prompt ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L872-L887)). A compaction that
keeps nothing stores its own `id` as `firstKeptEntryId`
([`appendCompaction`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/session-manager.ts#L1299-L1325)). The doc also
describes a fallback for a kept entry that is missing from the path. It says that omitted raw
entries affect neither the cut nor the summary
([doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L83)).

### 7. The summary request

**Prompt.** The request has a system prompt and one user message
([`buildSummarizationContext`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L684-L695)).
The system prompt says "You are a context summarization assistant" and tells the model not to
continue the conversation
([`SUMMARIZATION_SYSTEM_PROMPT`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/utils.ts#L162-L164)). The
user message is `<conversation>…</conversation>`, then the optional
`<previous-summary>…</previous-summary>`, then the instructions
([assembly](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L715-L731)). The first instructions
ask for a "structured context checkpoint summary". Its sections are Goal, Constraints &
Preferences, Progress (Done, In Progress, Blocked), Key Decisions, Next Steps and Critical Context
([`SUMMARIZATION_PROMPT`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L509-L540)). A
repeated compaction uses an update prompt that keeps, adds and moves items between those sections
([`UPDATE_SUMMARIZATION_PROMPT`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L542-L581)).
The span-prefix prompt asks for Original Request, Progress So Far and Context Needed to Continue
([`TURN_PREFIX_SUMMARIZATION_PROMPT`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L931-L944)).

**Serialization.** Pi first converts its own message kinds to model messages. Bash runs, custom
messages and summaries become user messages
([`convertToLlm`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/messages.ts#L157-L205)). System messages and the
compaction entry itself are left out
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L98-L102)).
`serializeConversation` then writes plain text, so the model does not try to continue it:
`[User]: …`, `[Assistant]: …`, `[Assistant tool calls]: read(path="foo.ts"); …` and
`[Tool result]: …`, joined by blank lines
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/utils.ts#L107-L156)).

**Dropped thinking.** Thinking blocks are not serialized. The comment gives three reasons.
Providers return summaries of the real reasoning. Replayed thinking is often not in the model's
live context. And it can make the request larger than the context it summarizes
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/utils.ts#L115-L119)).

**Tool results.** Each tool result keeps its first 2,000 characters, then
`[... N more characters truncated]` ([`TOOL_RESULT_MAX_CHARS`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/utils.ts#L94-L105)).
Tool-call arguments are not cut.

**Output cap.** The summary request sets no `maxTokens` of its own. The `_reserveTokens` argument
is "Unused" and kept only for old callers
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L697-L703)). So the request uses the
model's `maxTokens`. The shared request builder lowers it to fit the context window, with a
safety margin ([`clampMaxTokensToContext`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/api/simple-options.ts#L15-L35),
[`buildBaseOptions`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/api/simple-options.ts#L49-L59)).

**Model and thinking.** The request uses the session's current model. A virtual model is routed
first. Auth is resolved only for Pi's own summary, not for an extension's
([`_runDefaultCompaction`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L2940-L2964),
[`_getSummarizationRequestAuth`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L631-L671)). If the
model supports reasoning, the session's thinking level is passed
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L597-L611)). The request goes
through the same stream function as the agent. A different summary model needs an extension, as
the `custom-compaction.ts` example shows ([doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L334-L368)).

**Cache writes and retry.** `completeSummarization` sets `cacheRetention: "none"` so one-off
summaries do not write to the prompt cache. It wraps the call in `retryAssistantCall` with the
session's retry settings ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L613-L640),
[retry defaults](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/settings-defaults.ts#L18-L26)). A retry emits
`summarization_retry_scheduled`, `summarization_retry_attempt_start` and
`summarization_retry_finished`
([callbacks](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3941-L3970)). An aborted response is never
retried ([`retryAssistantCall`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/utils/retry.ts#L261-L306)).

**Failure.** An `error` stop or a `length` stop throws, because a cut summary "must not become a
session checkpoint". A tool call in the reply also throws
([`getSummarizationFailure`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L583-L595),
[checks](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L744-L750)). The caller catches the
error, emits `compaction_end` with `errorMessage`, emits `session_compact_failed`, and writes no
entry. Manual compaction rethrows. Automatic compaction returns false
([auto](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3430-L3461),
[manual](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3107-L3130)).

**Abort.** Each compaction has its own `AbortController`, and the signal goes to the request.
`abortCompaction()` aborts both kinds. `abort()` calls it too. After the request returns, Pi checks
the signal and treats an abort as "Compaction cancelled", with `aborted: true` and no
`errorMessage` ([`abortCompaction`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3133-L3139),
[auto checks](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3337-L3393)).

**Usage.** `compact()` returns the summary usage, the sum of both usages for a split span. Pi stores
it on the entry ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L1052-L1058)). Session
statistics add `usage` from every `compaction` and `branch_summary` entry, so totals include
summarization ([`getSessionStats`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L4395-L4413)). The
summary request is not an assistant message in the session.

### 8. File lists in `details`

Pi collects paths from `read`, `write` and `edit` tool calls in the summarized messages and the
span prefix. Calls made from code-mode scripts count through the tool result's `nestedCalls`
([`extractFileOpsFromMessage`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/utils.ts#L27-L62)). It also
adds the lists of the previous compaction, unless that one came from an extension (`fromHook`)
([`extractFileOperations`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L57-L88)). A file that
was written or edited is "modified". A file that was only read is "read". Both lists are sorted
([`computeFileLists`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/utils.ts#L64-L73)). Pi appends them to
the summary text as `<read-files>` and `<modified-files>` blocks and stores them as
`details: { readFiles, modifiedFiles }`
([`formatFileOperations`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/utils.ts#L75-L88),
[`compact`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L1044-L1058)). The lists only grow,
so a file stays listed after it leaves the context. Paths are as the model wrote them.

### 9. The `CompactionEntry`

```typescript
interface CompactionEntry<T = unknown> {
  type: "compaction";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: T;
  usage?: Usage;
  fromHook?: boolean;
  systemMessage?: SystemMessage;
}
```

([type](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/session-manager.ts#L91-L104)). `appendCompaction` adds the entry
as a child of the current leaf and moves the leaf. It copies the current system message into
`systemMessage`, so the prompt and tool loadout survive the cut. It replaces a missing
`firstKeptEntryId` with the entry's own `id`
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/session-manager.ts#L1299-L1325)). The entry is appended like
every other entry, so the raw messages stay in the file.

After writing, Pi reloads the agent's messages from the projection and computes
`estimatedTokensAfter` ([auto path](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3395-L3423)).
`CompactionResult` adds that field, which the entry does not store
([`CompactionResult`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L104-L114)).

### 10. Rebuilding the model context

`buildContextEntries` walks the branch and finds the latest compaction. It returns that entry,
then the entries before it from `firstKeptEntryId` on, without their system messages, then every
entry after it ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/session-manager.ts#L468-L514)). A compaction
entry projects to its `systemMessage` and a `compactionSummary` message
([`sessionEntryToContextMessages`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/session-manager.ts#L439-L466)). An
older compaction inside the kept range projects to nothing
([`buildSessionProjection`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/session-manager.ts#L545-L576)). When sent,
the summary becomes a user message: "The conversation history before this point was compacted
into the following summary:" followed by the summary in `<summary>` tags
([prefix](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/messages.ts#L11-L17),
[conversion](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/messages.ts#L185-L192)).

So the model sees: system message, summary, kept tail, newer messages. The doc draws the same
picture ([doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md#L43-L81)).

### 11. How the modes show a compaction

`AgentSession` emits two events. `compaction_start` carries `reason` (`manual`, `threshold` or
`overflow`). `compaction_end` carries `reason`, `result` (absent on failure), `aborted`,
`willRetry` and an optional `errorMessage`
([event types](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L223-L234)).

**Interactive.** On `compaction_start` the mode shows a spinner. Its label is "Compacting
context..." for manual and "Auto-compacting..." for automatic compaction. Overflow adds the prefix
"Context overflow detected, ". Esc now calls `abortCompaction()`, and the editor stays open
([handler](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3923-L3941),
[indicator](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/components/status-indicator.ts#L85-L100)). On
success, `compaction_end` clears the chat, redraws the kept entries, adds the summary block and a
"Compaction: N tokens billed (~$x)" line. On abort it shows "Compaction cancelled" or
"Auto-compaction cancelled". On failure it shows the error. Then it flushes the compaction queue
([handler](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3943-L3993),
[cost line](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L4426-L4441)). The summary
block reads `[compaction]` and "Compacted from N tokens", and expands to the full summary
([component](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/components/compaction-summary-message.ts#L51-L99)).
An extension's compaction draft is drawn the same way from `entry_appended`
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3711-L3734)). A resumed
session draws the compaction-aware entries, summary first, and shows "Session compacted N times"
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L4503-L4518)). Older history
is not drawn.

**Print.** `pi --mode json` writes every session event as a JSON line, compaction events included
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/print-mode.ts#L82-L89),
[JSON doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/json.md#L128-L157)). Text mode prints only the last assistant
message, so a compaction is invisible there
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/print-mode.ts#L144-L166)). Automatic compaction and the
overflow retry still run, because they happen inside `session.prompt()`.

**RPC.** RPC forwards every session event to stdout in the same JSON shape
([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L329-L331)). `compact` answers with the
`CompactionResult`, `set_auto_compaction` toggles the setting, and `get_state` reports
`isCompacting` and `autoCompactionEnabled`
([types](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/rpc/rpc-types.ts#L46-L48),
[state](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L466-L478),
[commands doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/rpc-commands.md#L365-L417)). The RPC doc warns that
compaction and retries can follow `agent_end`, so a client waits for `agent_settled`
([doc](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/rpc.md#L69)).

## Implications for CDA-290 to CDA-293

Where our design stands today:

- ADR 0003 §4 defers compaction and calls in-run memory an "immutable canonical transcript". Its
  2026 amendment says compaction is Group 1's next stage
  ([ADR 0003](../adr/0003-mvp-context-planning-verification-and-session-memory.md)).
- ADR 0004 §3 says Agent Core performs "no history compaction"
  ([ADR 0004](../adr/0004-package-apis-and-dependency-direction.md)).
- ADR 0009 opens one Agent Run per Coding Task over the Session's Transcript, takes Steers through
  `SteerSource.take()` just before each Model Turn, and derives the Transcript from the Run Events
  in the Session file ([ADR 0009](../adr/0009-multi-prompt-sessions-and-session-resume.md) §1, §3,
  §4).
- Our `Model` type has no context window and no output limit
  ([`types.ts`](../../packages/ai/src/types.ts)). Agent Core settles `MODEL_FAILURE` on the finish
  reasons `max_output_tokens` and `error` ([`model-response.ts`](../../packages/agent-core/src/model-response.ts)).
  It does not tell an overflow error from other errors.
- Our assistant messages hold no thinking blocks, and Tool Results sit as `tool_result` blocks
  inside a user message.

### CDA-290: where compaction lives

- **A. Coding Agent only, between Agent Runs.** Coding Agent compacts the Session's Transcript
  before it opens the next Agent Run, as Pi's pre-prompt check does. Agent Core stays as ADR 0004
  §3 says. This covers neither growth inside one long Agent Run nor overflow recovery, which are
  Pi's two other triggers.
- **B. A port in Agent Core, called before each Model Turn.** This is Pi's `prepareNextTurn`
  shape. The run calls the port after a Model Turn's Tool Calls and before `SteerSource.take()`,
  so a waiting Steer is never summarized, as in Pi. Coding Agent implements the port. The run must
  then replace its Transcript, which ADR 0003 §4 and ADR 0004 §3 rule out today. A new Run Event
  must record the change. Without it, `transcriptFromRunEvents` cannot rebuild the Transcript.
- **C. Pure functions in Agent Core or a new package, driven by Coding Agent.** Pi's split: the
  Cut Point and the summary prompt are pure and testable, and the caller owns I/O and timing. This
  can combine with A or B.

Pi's precedent is A plus B plus post-run recovery, with all logic outside agent-core except one
hook.

### CDA-291: when compaction starts

- **Threshold.** Pi's rule needs a context window per model. Our `Model` has none. Recovery from
  an early `length` stop also needs the model's output limit. Pi's defaults are 16,384 reserved
  and 20,000 kept, with per-model overrides.
- **Measure.** Provider usage alone is stale after a compaction and absent after an error. The
  estimate alone is rough. Pi mixes them and keeps stale-usage guards. Our Turn Usage already
  carries input and cache tokens per Model Turn.
- **Between Model Turns.** Steers are taken "just before each Model Turn's request" (ADR 0002
  §8). Compacting before that call matches Pi's order. Pi also polls again after compaction for
  input typed meanwhile. Our `take()` is called once, after any compaction, so that needs no extra
  step.
- **Overflow and `length` recovery.** In Pi the recovery happens after the low-level run ends, but
  the same prompt continues. For us, the Agent Run has already settled `MODEL_FAILURE` with an
  Outcome Note. There are three options:
  - Recovery inside the Agent Run. Agent Core learns to classify an overflow and needs the port of
    option B. It must also decide whether the retry counts against Run Limits.
  - A new Agent Run for the same Coding Task. ADR 0009 §1 says an Agent Run has exactly one Coding
    Task, and the new run follows an Outcome Note.
  - No recovery. Only the threshold check runs.

  Pi omits the failed attempt with a `context_edit`. Our Transcript has no edits, so an omission
  is a new kind of record.
- **Manual compaction.** Pi aborts the run first. ADR 0009 refuses several Actions with
  `run_active`. A `session.compact` Action can do the same, or cancel the run first as Pi does.
- **Prompt Queue during compaction.** Pi needs a third queue in the interactive mode, because
  `prompt()` rejects during manual compaction. Our Session Controller already owns one Prompt Queue
  for every client. During a compaction between Agent Runs, no run is active. ADR 0009 §3.8 then
  opens a run at once, so the controller needs a "compacting" state that holds Follow-ups.

### CDA-292: Cut Point and summary request

- **Cut Point rule.** Pi never cuts at a tool result. For us that means never cutting at a user
  message that holds `tool_result` blocks. Steers, Verification feedback and Outcome Notes are
  plain user messages. ADR 0002 §8 says the Transcript alone cannot tell a Steer from a Coding
  Task. So a span rule that starts only at a Coding Task needs the Run Events. The other choice
  treats every plain user message as a start, as Pi does.
- **Budget.** Pi keeps about 20,000 estimated tokens. A Coding Task with many Tool Calls can exceed
  that alone, which is why Pi has the split-span second summary. Options: copy the split, or only
  cut at span starts and keep more.
- **Serialization.** Pi's tagged text format avoids a model that answers the conversation. Our
  Tool Results are already capped by the 40 KiB Output Budget. Pi cuts them again to 2,000
  characters for the summary only. Thinking does not apply to our messages.
- **Request.** Pi uses the Session's model and thinking level, no output cap of its own, no cache
  writes, the normal retry policy, and rejects a `length` stop, an error or a tool call. To copy
  "no cache writes", our `ai` package needs an option for it. The prompt wording belongs to
  Coding Agent, like the naming request in ADR 0009 §2.
- **Repeated compaction.** Pi re-summarizes the previous kept tail and updates the previous
  summary with a separate prompt. The file lists only grow.

### CDA-293: how compaction is stored in the Session file

- **Record.** ADR 0009 §4.2 already has records of Coding Agent's own beside Run Events. A
  `compaction` record can carry Pi's fields: `summary`, a pointer to the first kept message,
  `tokensBefore`, `details`, `usage`. Pi points with an entry id. Our lines have no ids, but Run
  Events carry `runId` and `sequence`, and Assistant Messages have ids. Another option is a record
  that holds the kept messages inline. It is larger but needs no pointer.
- **Deriving the Transcript.** ADR 0009 §4.6 joins the messages of all runs. With compaction the
  join starts at the latest `compaction` record: the summary as a user message, the kept tail, then
  later runs. Pi also stores a copy of the system message on the entry. Our `system_prompt` record
  already serves that role.
- **Usage.** Pi stores the summary usage on the entry and adds it to session totals. The `name`
  record in ADR 0009 §4.2 already carries a naming request's `usage`. A summary request is not a
  Model Turn. The definitions of Session Usage and Turn Cost must say whether it counts.
- **Redraw.** Pi's resumed view shows only the summary and the kept tail. ADR 0009 §4.9 replays
  every stored line. Options: keep the full history with a compaction row where it happened, or
  hide the older part as Pi does.
- **Run Events.** A compaction inside an Agent Run (option B of CDA-290) is a Run Event and needs
  a place in the Run Event union. A compaction only between runs can be a Coding Agent record, like
  `interrupted`.

## Open points the sources did not settle

- The interactive mode flushes its compaction queue with `void` after `compaction_end`. Whether
  that input reaches the catch-up steering poll after `prepareNextTurn` or only the next poll
  depends on timing. No test covers it, and nothing was run.
- Under a virtual model, `_exceedsCompactionThreshold` takes the routed model's context window
  but reads the overrides of the selected model's key
  ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L853-L861)). The sources do not say whether
  this is intended.
- Pi gives no rationale for the 16,384 and 20,000 defaults or the 2,000-character cut beyond the
  comments quoted here.
- For a previous `firstKeptEntryId` that is missing from the path, the code read here suggests the
  fallback. `buildContextEntries` then keeps no entry before the compaction, so the next range
  starts right after it ([source](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/session-manager.ts#L499-L511)). No
  test for this case was read.
