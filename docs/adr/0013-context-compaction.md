# Context Compaction

Status: accepted

Date: 2026-12-08

## Context

A Session keeps one Transcript across all of its Agent Runs
([ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §1). Every Coding Task, Tool Result,
Steer and Outcome Note makes it longer. [ADR 0003](./0003-mvp-context-planning-verification-and-session-memory.md)
§4 deferred compaction, and its 2026-11-26 amendment kept it deferred as the next stage of Group 1.
If a Session or a Coding Task outgrows the model's Context Window today, the Model Provider
refuses the request. The Agent Run then settles `MODEL_FAILURE`.

This record decides Compaction: Coding Agent replaces the older part of the Transcript with one
Compaction Summary, so that later model requests fit the Context Window. It is item 2 of the Pi
feature gap and stage 2 of Group 1. Pi is the reference, not a dependency: `earendil-works/pi`
v1.8.0, commit `00ba0b0`, starting from `packages/coding-agent/docs/compaction.md`.

Three research notes support it:

- `docs/research/pi-compaction.md`, from
  [CDA-287](https://datn-fit-hcmus.atlassian.net/browse/CDA-287). Pi compacts in its coding agent
  through the `prepareNextTurn` hook of its agent core. If context tokens pass the window minus
  16,384, Pi compacts and keeps about 20,000 recent tokens. After an overflow or an early `length`
  stop, it compacts and retries once. It stores a `compaction` entry with file lists.
- `docs/research/compaction-in-other-agents.md`, from
  [CDA-288](https://datn-fit-hcmus.atlassian.net/browse/CDA-288). Claude Code, Codex, Gemini CLI
  and OpenCode compact inside a running task before the next request. Their thresholds go from 50%
  to 90% of the window. Only OpenCode and Claude Code compact and retry after an overflow, and none
  of the four compacts after a `length` stop.
- `docs/research/provider-context-overflow.md`, from
  [CDA-289](https://datn-fit-hcmus.atlassian.net/browse/CDA-289). Every Model Provider refuses an
  oversize request before it streams, with HTTP 400, and Anthropic also with 413. `packages/ai`
  maps all of these refusals to one `MODEL_FAILURE`. Context Tokens are input plus cache read,
  cache write and output tokens.

This record consolidates the decisions of the Wayfinder map
[CDA-286](https://datn-fit-hcmus.atlassian.net/browse/CDA-286), authored under
[CDA-300](https://datn-fit-hcmus.atlassian.net/browse/CDA-300):

- [CDA-290](https://datn-fit-hcmus.atlassian.net/browse/CDA-290): where compaction lives, the
  `TranscriptCompactor` port, the Run Events and the vocabulary.
- [CDA-291](https://datn-fit-hcmus.atlassian.net/browse/CDA-291): the Compaction Threshold, Context
  Tokens, the thrash guard, Overflow Recovery and the requirement for `packages/ai`.
- [CDA-292](https://datn-fit-hcmus.atlassian.net/browse/CDA-292): the Cut Point, the Kept Messages
  budget, the summary request and the Compaction Summary.
- [CDA-293](https://datn-fit-hcmus.atlassian.net/browse/CDA-293): the Session file record, the
  versions, `details`, the fold on resume and Session Usage.
- [CDA-294](https://datn-fit-hcmus.atlassian.net/browse/CDA-294): the configured Context Window.
- [CDA-295](https://datn-fit-hcmus.atlassian.net/browse/CDA-295): the compaction settings in the
  Settings File, and the build order of the shared loader.
- [CDA-296](https://datn-fit-hcmus.atlassian.net/browse/CDA-296): the `session.compact` Action and
  the Session Controller state.
- [CDA-297](https://datn-fit-hcmus.atlassian.net/browse/CDA-297): how compaction shows in the TUI,
  decided on the prototype of branch `prototype/cda-297-compaction-in-tui`.
- [CDA-298](https://datn-fit-hcmus.atlassian.net/browse/CDA-298): headless runs, `events.jsonl`,
  `run.json` and the Harbor adapter.

Scope. Compaction has four triggers, as in Pi: the Compaction Threshold before the first Model Turn
of a Coding Task, the Compaction Threshold between Model Turns, Overflow Recovery, and a manual
`session.compact`. Headless runs compact. These stay out of scope:

- Extension hooks for compaction, such as Pi's `session_before_compact` and
  `session_compact_failed`. ADR 0011 belongs to Group 2, and this record leaves a seam only (§15).
- Branch summaries and context edits, Pi's `branch_summary` and `context_edit`. The Session file is
  linear (ADR 0009 §4.2).
- The settings feature of item 9, such as a `/settings` view or settings in a repository.
- Binding `/compact`, which Group 2's slash-command router does.
- A limit across a whole Session.
- A Manual Compaction during an Agent Run (§11).

Two terms belong to `packages/ai/CONTEXT.md`. Group 1 proposes them to Group 3, and they wait for
[CDA-255](https://datn-fit-hcmus.atlassian.net/browse/CDA-255). This record uses them as follows:

- **Context Window**: the most tokens, input and output together, that one request to a model can
  use.
- **Context Overflow**: a provider's refusal of a request, or early end of its reply, because the
  request and the reply do not fit the model's Context Window.

## Decision

### 1. Where compaction lives

- Coding Agent holds all compaction logic: Context Tokens, the Compaction Threshold, the Cut Point,
  the summary request, the wording of the Compaction Summary, the settings, storage and the
  `session.compact` Action. Its pure functions live in `packages/coding-agent/src/compaction/`.
- Agent Core holds no compaction logic. It calls the `TranscriptCompactor` port at fixed points,
  checks the result with `applyCompaction`, replaces the start of the Transcript, and emits the Run
  Events. ADR 0004 §10 gives the port, in its 2026-12-08 amendment of §3. ADR 0002 §8 gives the
  phase, the Run Events and their order, in its 2026-12-08 amendment.
- Automatic Compaction happens inside an Agent Run. Agent Core calls the port before every Model
  Turn, the first one included, so the threshold between Coding Tasks and the threshold between
  Model Turns share one path. Overflow Recovery also runs inside the Agent Run.
- Manual Compaction happens outside any Agent Run, while no Agent Run is active. It calls the same
  Coding Agent function as the port.
- So the Session file holds two forms of compaction. An Automatic Compaction is stored as Run
  Events of its Agent Run. A Manual Compaction is stored as a `compaction` record of Coding Agent's
  own. Resume derives the Transcript from both forms, in file order (ADR 0009 §4.6, as amended on
  2026-12-08).

Each part of the decision is recorded once:

| Part | Record |
| --- | --- |
| The `TranscriptCompactor` port, `applyCompaction`, the fold of `transcriptFromRunEvents`, the `context_overflow` contract of `ai` | ADR 0004 §10, 2026-12-08 amendment of §2 and §3 |
| The `compacting` phase, the two Run Events, their order, the invariants, Overflow Recovery inside an Agent Run | ADR 0002 §8, 2026-12-08 amendment |
| Memory and the system prompt paragraph | ADR 0003 §5, 2026-12-08 amendment |
| The Compaction Summary wording and the summary request's texts | ADR 0009 §2 |
| The Session file, resume, redraw, the Session Controller, the Prompt Queue and the TUI | ADR 0009 §12, 2026-12-08 amendment |
| Headless runs, `events.jsonl`, `run.json`, headless cost and the Harbor adapter | ADR 0005 §1, 2026-12-08 amendment |
| The Extension seam and the `RunEvent` union of the public contract | ADR 0011 §9, 2026-12-08 amendment |
| The threshold, Context Tokens, the Context Window, the settings, the Cut Point, the summary request and `details` | this record |
| Tool Result Pruning: the candidates, the order, the Pruning Goal, the replacement texts and `applyPruning` | this record, §18 (CDA-560) |

### 2. The Compaction Threshold

- Compaction Threshold = Context Window − Output Reserve.
- Output Reserve = max(the `outputReserve` setting, the output cap that Coding Agent sends for the
  Session's model). The setting defaults to 16,384 (§5). For an ordinary Model Turn, Coding Agent
  requests 32,000 output tokens for `anthropic` before applying the model's known Output Limit
  ([ADR 0004 §2](./0004-package-apis-and-dependency-direction.md)).
- If the result is below half the Context Window, the threshold is half the Context Window. A small
  window then does not compact before every Model Turn.
- If Context Tokens are above the threshold, the `shouldCompact` method of the port returns true.
- Examples using the output cap actually sent:

| Context Window | Output cap | Compaction Threshold |
| --- | --- | --- |
| 200,000 | 32,000 (`anthropic`) | 168,000 |
| 128,000 | none | 111,616 |
| 1,000,000 | none | 983,616 |
| 1,000,000 | 32,000 (`anthropic`) | 968,000 |
| 24,000 | none | 12,000 |

- Reason for the output cap: models before Claude 4.5 refuse a request whose input plus
  `max_tokens` exceeds the window, and `claude-opus-4-1` is still in the catalog. With 16,384
  alone, such a run is refused between about 168,000 and 183,616 input tokens, with an error text
  that no source documents.
- The output cap is not a separate setting.

**Amendment (CDA-558).** The Compaction Threshold is a percentage of the Context Window. With the
formula above, a 1,000,000-token window gives 983,616, so compaction almost never ran. The new
`thresholdPercent` setting (§5) defaults to 75.

- Percent part = floor(Context Window × `thresholdPercent` / 100).
- Compaction Threshold = min(percent part, Context Window − Output Reserve). The Output Reserve is
  the same as above.
- The threshold is never below floor(Context Window / 2). The floor still stops a small window
  from compacting before every Model Turn. It never lifts the threshold above the percent part,
  because `thresholdPercent` is at least 50.
- `thresholdPercent: 100` gives the threshold of the formula above.
- Examples using the output cap actually sent:

| Context Window | Output cap | `thresholdPercent` | Compaction Threshold |
| --- | --- | --- | --- |
| 1,000,000 | none | 75 | 750,000 |
| 1,000,000 | none | 50 | 500,000 |
| 200,000 | 32,000 (`anthropic`) | 75 | 150,000 |
| 200,000 | 32,000 (`anthropic`) | 100 | 168,000 |
| 200,000 | 32,000 (`anthropic`) | 50 | 100,000 |
| 24,000 | none | 75 | 12,000 |

### 3. Context Tokens

Context Tokens are the tokens that the next model request of a Session sends.

- Context Tokens = the usage of the latest Assistant Message produced after the latest compaction,
  plus the estimate of every message after that Assistant Message.
- The usage counts `inputTokens + (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0) +
  outputTokens`, as Table C of `docs/research/provider-context-overflow.md` gives.
- The estimate of a message is its character count divided by 4, rounded up. It counts text, Tool
  Call names and arguments, and Tool Result content. **Amendment (CDA-363).** It also estimates
  Reasoning Block text. **Amendment (CDA-598).** It leaves out the reasoning of Gemini models, which
  is never sent back ([ADR 0029](./0029-live-reasoning.md) §5). The usage that the provider reports
  still counts it.
- Sometimes no such Assistant Message exists, or its usage is missing or zero. Then Context Tokens =
  the estimate of the whole Transcript plus the estimate of the system prompt and the Tool
  Declarations. Examples are the first Model Turn of a Session and the first Model Turn after a
  Manual Compaction.
- The usage of an Assistant Message that a compaction kept is never used, because it describes a
  request that still held the replaced messages.
- Coding Agent computes the estimate of the system prompt and the Tool Declarations once. It binds
  that number into the port as it composes the Agent Run. The provider's usage counts them, but the
  Transcript does not hold them.
- Coding Agent knows where the messages after the latest compaction begin. Inside an Agent Run, it
  knows this from its own port's compactions. For the carried Transcript, it knows this from the
  fold over the Session file (ADR 0009 §4.6, as amended), which returns the latest compaction.
- After a model change, the measure keeps the latest valid usage, also the usage of another model
  (§4).
- **Amendment (CDA-363).** `outputTokens` includes reasoning. The next request can send it again
  only for the same model and API variant under ADR 0004 §10.
- An estimate alone was rejected, because four characters per token undercounts code and
  Vietnamese text. Usage alone was rejected, because it is missing on the first Model Turn and
  stale after a compaction.

### 4. The Context Window

**Amendment (CDA-354).** `Model.contextWindow` holds the validated Context Window when known.

**Amendment (CDA-357).** Compaction uses the Context Window declared by a curated catalog model
when available. The configured Context Window applies when that field is absent. The evaluation
model `opencode`/`deepseek-v4.1-flash` declares 1,000,000 tokens, preserving the evaluation's
983,616-token threshold (§2).

- The setting is `compaction.contextWindow`, a whole number above zero, with a default of
  1,000,000 (§5).
- One function in `packages/coding-agent/src/compaction/`, `contextWindowFor(model)`, is the only
  place that turns a model into a Context Window. It returns the model's `contextWindow` when
  known, and the setting otherwise (CDA-320). Use a Models File override to correct an inaccurate
  catalog value.
- `packages/coding-agent/src/agent-run-factory.ts` calls `contextWindowFor` each time it composes
  an Agent Run. The same number goes to the `TranscriptCompactor` port, to `ControllerState.context`
  and to `run.json`.
- The port takes `contextWindow: number | undefined`. With `undefined`, `shouldCompact` always
  returns false, and the Kept Messages budget has no cap of a quarter of the window (§8). Overflow
  Recovery and Manual Compaction still work, because they need no window. Coding Agent always passes
  a number today.
- The evaluation model originally relied on the 1,000,000-token fallback to match Pi's window
  (ADR 0005 and ADR 0007). Before the catalog declared that window, a 200,000-token fallback
  would have triggered compaction above 183,616 tokens.
- Cost of the fallback: on a model with an unknown window smaller than the configured value, the
  threshold may miss a chance to start a compaction before the provider refuses the request at
  the real window. Overflow Recovery then compacts and retries once. Until Group 3 builds the
  classifier of §13, that refusal settles `MODEL_FAILURE`. Set a lower fallback for models with
  unknown windows, or use a Models File override to set an individual model's window.
- A model change between Agent Runs resolves the Context Window again for the next Agent Run, from
  that run's model (ADR 0009 §9.5, as amended). It follows the model's known Context Window or
  falls back to the setting. Nothing new goes to the Session file.

### 5. Settings

The four compaction settings live under one `compaction` key of the Settings File, the global
`<CODING_AGENT_HOME>/settings.json` that [CDA-280](https://datn-fit-hcmus.atlassian.net/browse/CDA-280)
decided:

```json
"compaction": {
  "enabled": true,
  "contextWindow": 1000000,
  "outputReserve": 16384,
  "keptMessagesBudget": 20000
}
```

- Defaults: `enabled` is true, `contextWindow` is 1,000,000, `outputReserve` is 16,384 and
  `keptMessagesBudget` is 20,000.
- Coding Agent does not read Pi's `reserveTokens` and `keepRecentTokens`, because the glossary
  avoids those names.
- Coding Agent reads only the global file, never a file in a repository. A file in a repository can
  set a small Context Window and make every Model Turn pay for a summary request. CDA-280 reads only the
  global file for the same reason, spend.
- Coding Agent reads the file once at startup. Ctrl+N and Ctrl+R keep the values, and a change takes
  effect at the next start.
- The environment variable `CODING_AGENT_COMPACTION` overrides `enabled`. It takes `true`, `1`,
  `false` or `0`, with case ignored, and a blank value counts as unset. This is the parsing of
  `CODING_AGENT_CACHE_WARMING_NOTICES` in [CDA-284](https://datn-fit-hcmus.atlassian.net/browse/CDA-284).
- Precedence for each setting: a valid environment value, then a valid file value, then the
  default.
- Valid values: `enabled` is a JSON boolean. `contextWindow`, `outputReserve` and
  `keptMessagesBudget` are whole numbers above zero (`Number.isSafeInteger` and greater than 0). No
  rule compares two settings: §2 keeps the threshold at half the window or more, and §8 caps the
  Kept Messages budget at a quarter of the window. A `compaction` value that is not an object makes
  each of its four keys invalid. Coding Agent ignores a key that it does not know, inside
  `compaction` or outside it, so a file written for a newer build still works.
- Both Evaluation Profiles read the same file and variable. `--profile terminalbench` still changes
  only `RunLimits` (ADR 0005 §5). A TerminalBench container has no Settings File, so an evaluation
  uses the defaults unless the job passes the variable.
- The switch: `enabled: false` means that Coding Agent passes no `compactor` to `openAgentRun`.
  Then neither the threshold nor Overflow Recovery runs. `session.compact` still works.

An invalid value:

- On the TUI path, an invalid value never stops the start. The value falls back to the next tier,
  and Coding Agent shows one startup notice for each problem. If the file is not valid JSON or
  cannot be read, Coding Agent shows one notice, and every file value falls back to its default. A
  missing file gives no notice. This is the policy of CDA-280.
- In headless, three problems end the process with exit code 2 before any Agent Run opens. They
  are an invalid value of the variable or of a `compaction` key, and a file that is not valid JSON
  or cannot be read. One line on standard error names the variable or the key and its rule, never
  the value. A missing file is not an error. Nobody reads a notice in an unattended
  run, and a typo such as `CODING_AGENT_COMPACTION=fasle` must not run a whole comparison job with
  compaction on.
- Headless reads only the `compaction` part of the file. `cacheWarming` stays `"off"` in headless
  ([CDA-280](https://datn-fit-hcmus.atlassian.net/browse/CDA-280) §2),
  so headless does not check that key. An invalid `cacheWarming` does not stop the run.

| Problem | Text |
| --- | --- |
| startup notice, invalid key | Ignored compaction.outputReserve in settings.json: it must be a whole number above zero. Using 16,384. |
| startup notice, invalid variable | Ignored CODING_AGENT_COMPACTION: it must be true, 1, false or 0. |
| startup notice, file not JSON | Ignored settings.json: it is not valid JSON. Using the default values. |
| headless standard error | `coding-agent: invalid configuration: compaction.outputReserve in <path> must be a whole number above zero` |

The loader and the build order:

- `packages/coding-agent/src/settings-file.ts` reads `<CODING_AGENT_HOME>/settings.json` once. A
  missing file counts as an empty object. The loader parses the JSON and returns the object and a
  list of problems. A problem names a key, never a value.
- Each feature reads its own part. `compactionSettingsOf(file, env)` returns the four values and
  its own problems. The TUI path turns problems into startup notices, and headless turns them into
  exit code 2.
- Group 1 builds the loader as the first ticket of
  [Build Stage 2: context compaction](https://datn-fit-hcmus.atlassian.net/browse/CDA-285). The
  cache warming settings ticket of CDA-284 builds on it and adds its own reader beside
  `compactionSettingsOf`.

**Amendment (CDA-373).** Interactive startup also reads `scopedModels` and `defaultThinkingLevel`
through the shared Settings File loader. `scopedModels` is an ordered array of Model Reference
strings or objects with `model` and an optional `thinkingLevel`. These are the only fields in an
entry object. The Thinking Levels are `off`, `low`, `medium`, `high` and `max`. Only the explicit
`thinkingLevel` field sets a level. Globs are invalid. Every colon is literal, including endings
such as `:high` and `:default`. For example, `custom/demo:high` names the exact model ID `demo:high`
in either entry form. Settings File parsing keeps that reference even when the model is unknown.
Identity resolution in CDA-382 uses the complete reference.

An invalid `scopedModels` key is ignored with one startup TUI notice. Malformed entries in an
array are skipped with one combined notice that names their positions. The application keeps the
remaining references verbatim in file order, including unresolved or duplicate references, for
later resolution. An invalid `defaultThinkingLevel` is ignored with its own startup TUI notice.
The notices keep Settings File values out of the TUI. `Ctrl+N` and `Ctrl+R` keep the startup values.
The TUI never writes the Settings File. `coding-agent run` ignores both keys and their levels.

**Amendment (CDA-375).** Interactive startup reads `defaultModel` from the Effective Settings
(ADR 0016 §3.3). It takes one Model Reference without globs, with colons treated literally. A
malformed value is ignored with one startup notice that omits the value. A valid reference is
resolved only when startup reaches that source (ADR 0009 §9.5). Selecting a model saves the Session's selection.
`coding-agent run` requires `--model` and ignores `defaultModel`.

**Amendment (CDA-558).** The `compaction` key holds a fifth setting, `thresholdPercent`, which §2
uses for the Compaction Threshold. This example shows the defaults:

```json
"compaction": {
  "enabled": true,
  "contextWindow": 1000000,
  "thresholdPercent": 75,
  "outputReserve": 16384,
  "keptMessagesBudget": 20000
}
```

- The default is 75. A valid value is a whole number from 50 to 100 (`Number.isSafeInteger`,
  50 or more and 100 or less). For example, 9, 49, 101, 75.5 and `"75"` are invalid.
- Reason for the lower bound of 50: below 50%, the Kept Messages (up to 20,000 tokens, §8) plus
  the Compaction Summary can stay above the threshold of a small window. Then every Model Turn
  compacts, and the thrash guard (§6) turns compaction off for the rest of the Coding Task. For
  example, a 200,000-token window at 10% gives a threshold of 20,000. At 50% or more, the floor of
  §2 is always half the Context Window.
- Like the other compaction keys, it is global-only, headless reads and checks it, and a change
  applies to the next Agent Run. `/settings` shows it in the Compaction section.
- An invalid value follows the rules above. On the TUI path it gives one startup notice and falls
  back to 75. In headless, it ends the process with exit code 2 before any Agent Run opens.
- No environment variable overrides it. No rule compares it with another setting.
- A `compaction` value that is not an object makes each of the five keys invalid.

| Problem | Text |
| --- | --- |
| startup notice, invalid key | Ignored compaction.thresholdPercent in settings.json: it must be a whole number from 50 to 100. Using 75. |
| headless standard error | `coding-agent: invalid configuration: compaction.thresholdPercent in <path> must be a whole number from 50 to 100` |

### 6. The thrash guard and a failed threshold compaction

- A compaction can leave Context Tokens above the threshold. An example is a large batch of Tool
  Results after `keepFrom` (§8). The next Model Turn then compacts again, and that compaction can
  replace the batch.
- Thrash guard: the port counts the `threshold` compactions before consecutive Model Turns. After
  two in a row, `shouldCompact` returns false for the rest of the Agent Run. Overflow Recovery still
  runs.
- The count goes back to zero after a Model Turn with no compaction before it, and at each new
  Agent Run. `overflow` compactions and Manual Compactions do not count.
- The guard lives in Coding Agent's port, and Agent Core does not change. So `shouldCompact` is
  synchronous, with no side effects, but not pure: it reads the Transcript and the port's record of
  its own compactions.
- The port reports the guard through a callback, at most once per Agent Run. Coding Agent binds
  the callback as it composes the Agent Run. The Session Controller adds a Session notice (ADR 0009
  §7.2, as amended), and headless prints one line on standard error (ADR 0005 §3, as amended).
- After one failed `threshold` compaction, Agent Core does not call `shouldCompact` again in that
  Agent Run. Overflow Recovery still runs, and the next Agent Run checks again. A retry before
  every Model Turn was rejected. It can pay for one failed summary request per Model Turn, for
  example for "nothing to compact".

### 7. Overflow Recovery

Overflow Recovery compacts the Transcript and runs a Model Turn again, once, after that Model Turn
ends in a Context Overflow. ADR 0002 gives its order inside an Agent Run.

- Only a Context Overflow starts it:
  1. an error event that `ai` classifies as a Context Overflow, before or during the stream.
  2. a finish with Anthropic's `model_context_window_exceeded`, which `ai` maps to the finish
     reason `context_overflow`. Today it maps to `other`, and the Agent Run accepts the cut reply
     as a success.
- Agent Core settles both signals as `MODEL_FAILURE` with `details.reason: "context_overflow"`.
  Overflow Recovery reads only that field.
- A `length` stop (`max_output_tokens`) does not start it, and still settles `MODEL_FAILURE`.
  `Model` has no output cap, so nothing can tell an early stop from a stop at the cap. ADR 0005
  records `opencode` stopping at a 65,536-token output cap, where compaction does not help. None of
  Claude Code, Codex, Gemini CLI and OpenCode compacts after a `length` stop.
- A reply that finishes with success while its input exceeds the window, Pi's "silent overflow",
  needs no rule. The next `shouldCompact` sees its usage above the threshold.
- Gemini's `CONTINUATION` is not a Context Overflow. Its mapping stays with Group 3.
- Overflow Recovery runs once per Model Turn. If the retried Model Turn ends in a Context Overflow,
  the Agent Run settles `MODEL_FAILURE` with that failure. A Context Overflow in a later Model Turn,
  after a Model Turn that completed, starts Overflow Recovery again. Pi resets its flag the same
  way.
- Run Limits bound the cost: each attempt counts as a Model Turn, and the compaction counts toward
  `maxDurationMs` and `maxCostUsd`.
- Until Group 3 builds the classifier of §13, no signal reaches Agent Core, and
  a Context Overflow settles `MODEL_FAILURE` as today. The threshold path does not wait for `ai`.
  Overflow Recovery is built and tested against a fake `ModelPort` that emits the new signals.

### 8. The Cut Point and the Kept Messages

- `keepFrom` is the index just after the latest Assistant Message in the Transcript. A compaction
  never replaces a message that the model has not answered yet. So Agent Core accepts a Cut Point
  only in the range `1 <= cutPoint <= keepFrom`, and message 0 is always replaced.
- A valid Cut Point is an Assistant Message, or a user message that holds no `tool_result` block.
  The rule reads only the Transcript, like Pi's. A Closing Tool Result is a `tool_result` block, so
  it is never a Cut Point. A Coding Task, a Steer, an Outcome Note and Verification feedback can be
  one. A cut at a user message with a `tool_result` block also fails check I3, and Agent Core
  refuses it.
- The Kept Messages budget is the `keptMessagesBudget` setting, 20,000 estimated tokens by default,
  and at most a quarter of the Context Window. A model with a 32,000-token window keeps at most
  8,000. Without a known Context Window, the budget has no such cap.
- The search walks back from the newest message and adds up the estimates of §3. When the sum
  reaches the budget at message `i`, the Cut Point is the first valid Cut Point from `i` up to
  `keepFrom`. If no valid Cut Point lies between `i` and `keepFrom`, the Cut Point is the newest
  valid Cut Point before `i`. If the whole Transcript stays under the budget, the Cut Point is the
  earliest valid Cut Point.
- Messages from `keepFrom` on are always kept, and they count toward the sum.
- **Amendment (CDA-531).** `applyCompaction` empties the Reasoning Blocks of Claude models in the
  Kept Messages: every block on the `messages` API variant, and every block of an OpenRouter model
  whose id starts with `anthropic/` or `~anthropic/`. Newer Claude models bind each thinking block
  to everything sent before it, so a block from before the Compaction fails the next request with
  HTTP 400. All of them go, because removing only some fails the same check. The emptied block stays
  in place, so a reply that held only reasoning is still a valid message. Live runs and Resume share
  this function, so a Session saved before this change is repaired when it is resumed. Reasoning
  Blocks of other models are kept.
- A larger kept part plus the Compaction Summary can stay above the Compaction Threshold. Then the
  next Model Turn compacts again, and the thrash guard of §6 bounds the repeats.
- Nothing to compact: when the only message before the Cut Point is a previous Compaction Summary,
  the port returns `failed` with the message "nothing to compact" and calls no model. With reason
  `threshold`, the Agent Run then stops calling `shouldCompact` (§6). With reason `overflow`, the
  Agent Run settles `MODEL_FAILURE`.

### 9. The summary request

**Amendment (CDA-375).** An interactive Session sends the summary request to the physical model
of its last Model Turn. Before the next Agent Run sends its first Model Turn, Automatic
Compaction uses the previous physical model. It skips a threshold check that cannot use that model.
Manual Compaction and required Overflow Recovery report a model availability failure. In a
headless run, the summary uses the run's model.

- The request holds a system prompt and one user message. It sends no tools, and it does not send
  the Transcript as messages. A request that sends the Transcript as it is cannot work after a
  Context Overflow, because the provider just refused that request. Also, a model with tools can
  call one instead of writing notes.
- Each replaced message becomes labeled text, with a blank line between entries:
  `[User]: {text}`, `[Assistant]: {text}`,
  `[Assistant tool calls]: {name}({arguments}); {name}({arguments})`, and `[Tool result]: {content}`.
  A Tool Result with `isError: true` becomes `[Tool error]: {content}`.
  **Amendment (CDA-363).** The summary request omits Reasoning Blocks from the rendered Transcript.
  **Amendment (CDA-559).** When the current Coding Task's prompt is a replaced message, its entry
  is `[User]: (The prompt of the current Coding Task, given whole in <current_task>.)`. The request
  sends the prompt whole in `<current_task>` (§10), so a long prompt is not sent twice. A prompt of
  blank text, which gets no `<current_task>`, keeps its own entry. A prompt among the Kept
  Messages is not in `<conversation>`, so `<current_task>` gets only its first 1,500 and last 500
  characters, cut as a Tool Result is below. Its whole size would add to a request that already
  holds the replaced messages, and could take it over the Context Window. The Kept Messages still
  hold the prompt whole.
- Each Tool Result and the arguments of each Tool Call keep at most 2,000 characters: their first
  1,500 and their last 500 characters, with `[... N characters cut ...]` between them, because
  bash and test output puts its verdict at the end. Pi keeps only the first 2,000 characters and
  does not cut arguments. Text from the person and from the model is not cut.
- The previous Compaction Summary is not serialized. Its notes go in `<previous_summary>`, with the
  update instructions (§10).
- The summary and naming requests both use `SessionModelPort`.
- Output cap, as [CDA-192](https://datn-fit-hcmus.atlassian.net/browse/CDA-192) decided for the
  naming request: `anthropic` gets `maxOutputTokens: 8192`, and the other providers get no cap.
  One cap for every provider fails on OpenAI reasoning models, which reject `max_tokens`, and on
  models that spend the cap reasoning. **Amendment (CDA-368).** The summary request omits the
  Thinking Level so the Model Provider uses its default.
  The request passes `cacheRetention: "none"`, as the naming request does, because no later
  request reads its prefix (amended by CDA-312, §17).
- Only a finished answer counts: finish reason `end_turn` or `stop_sequence`, as for the naming
  request. The port returns `failed` for a stop at the output cap, `content_filter`, an error,
  empty text after trimming, or any Tool Call. A cut summary must never replace part of the
  Transcript.
- The whole request has a timeout of 120,000 ms. Like the naming request, it races the stream
  against an abort, so a stream that ignores its signal still ends. A timeout makes the port return
  `failed`. Inside an Agent Run, `maxDurationMs` also applies.
- The port adds no retry of its own. The request uses the same `ai` retry settings as a Model Turn.
- An accepted cancel aborts the request through the port's signal, and the port returns
  `cancelled`.
- The naming request in `packages/coding-agent/src/session-name.ts` already has the set of
  finished reasons, the timeout race and the per-provider cap. The summary request can share them.

ADR 0009 §2 gives the texts of the request: its system prompt, the blocks of its user message, the
instructions and the focus block.

### 10. The Compaction Summary and `details`

The current Coding Task:

- When the prompt of the current Coding Task lies before the Cut Point, Coding Agent copies it word
  for word into the Compaction Summary, in `<current_task>`. Coding Agent knows the prompt because
  it opened the Agent Run with it, so no Run Event is needed.
- **Amendment (CDA-559).** Coding Agent always copies the prompt whole, whatever its size. The
  limit of 8,000 estimated tokens is removed, because a compaction must never change the person's
  question. The prompt is outside the budget of `<user_messages>` below. The summary request also
  sends it whole in its `<current_task>` when it is replaced, and its two ends when it is among
  the Kept Messages (§9).
- **Amendment (CDA-559).** Steers are copied word for word into `<user_messages>`, as below. The
  instructions no longer need to carry them.
- A Manual Compaction between Coding Tasks has no current Coding Task, so it copies no
  `<current_task>`. **Amendment (CDA-559).** It still copies the earlier Person Messages.

**Amendment (CDA-559).** The Person Messages:

- A Person Message is a message that the person wrote: the prompt of a Coding Task, or a Steer.
  Outcome Notes, Verification feedback, Tool Results, Extension Messages and Compaction Summaries
  are not Person Messages.
- Coding Agent copies every Person Message before the Cut Point word for word into
  `<user_messages>`, oldest first, each in its own `<message>` element. The current Coding Task's
  prompt stays in `<current_task>` and is not repeated there. Coding Agent does not trim the text.
  It only escapes the tags below.
- Coding Agent finds Person Messages from what it records, never by parsing message text:
  1. In the carried Transcript, the fold of the Session file marks each message by the record
     that added it. `run_started` and `steer_taken` add Person Messages. Every other record adds
     none. The Session Controller passes the indices to the Agent Run and to Manual Compaction.
  2. In the Agent Run, the port knows the prompt that opened the run. It wraps the run's
     `SteerSource`, so it knows the text of each Steer that the run takes. Agent Core appends each
     taken Steer as a user message with exactly that text, in the order taken. The port finds them
     in that order after the index that it already looked through.
  3. A repeated compaction takes the previous `details.userMessages` first, then the new Person
     Messages.
- The gaps, and the safe side that Coding Agent takes for each:
  - A Turn-triggered Extension Message (ADR 0014 §3.5) opens a Coding Task or steers one through
    the same `run_started` or `steer_taken` record. The record cannot tell it from the person's
    text, so it counts as a Person Message and is copied.
  - When the fold does not match the messages that Agent Core appended, or when the log does not
    fold to a Transcript of the Session's length, every user message with string content counts
    as a Person Message. A caller that passes no indices with a carried Transcript gets the same.
    These messages are copied, never lost.
  - A Verification feedback message with exactly the text of the next Steer that is not found yet
    can be taken for that Steer. The copied text is the same either way.
- The Person Messages other than the current prompt share a budget of a quarter of the Context
  Window, or 50,000 estimated tokens when no Context Window is known, with the estimate of §3.
  When they do not fit, the oldest whole messages are left out first. From the first message that
  does not fit, every older message is left out too, so no older message follows a gap. A message
  is never cut in the middle.
- When messages were left out, the block opens with one sentence that counts them, also the ones
  that earlier compactions left out: "N earlier messages from the person were left out." With one
  message, the sentence is "1 earlier message from the person was left out."
- The summary request's instructions say that Coding Agent keeps the person's own messages in
  `<user_messages>` and `<current_task>`, so the notes need not repeat them (ADR 0009 §2).

The read and modified file lists:

- Coding Agent collects paths from the Tool Calls in the replaced messages. It counts only a Tool
  Call whose Tool Result has `isError: false`. `read` adds its path to the read list. `write` and
  `edit` add their path to the modified list. A path in both lists stays in the modified list only.
  `bash`, `grep`, `find` and `ls` add nothing.
- A path inside the Repository Root is written relative to the Repository Root.
- The lists merge with the lists of the previous Compaction Summary. Each list keeps its 100
  newest paths.

The Compaction Summary is a `UserMessage` with string content, worded by Coding Agent. It wraps the
notes, the current Coding Task's prompt and the two file lists in `<compaction_summary>`, and ADR
0009 §2 gives its form. Coding Agent escapes every start or end tag of `compaction_summary`,
`current_task`, `read_files`, `modified_files` and `focus` in the text that it wraps: the notes,
the prompt, the paths and the focus text. **Amendment (CDA-559).** The summary also wraps the
Person Messages in `<user_messages>`, and Coding Agent also escapes `user_messages` and `message`,
in the Person Messages too, so a quoted `</user_messages>` cannot end the block early. In the summary request, it also escapes `conversation`
and `previous_summary` in every block (amended by CDA-312, §17). It escapes them as `WRAPPER_TAG` in
`packages/coding-agent/src/system-prompt.ts` escapes the Project Instructions tags. A paragraph of the system prompt explains the tag (ADR 0003 §5, as
amended).

Repeated compaction:

- After a compaction, the Transcript starts with the Compaction Summary, and the next compaction
  always replaces it, because `cutPoint >= 1`.
- Coding Agent sends the previous notes on their own in `<previous_summary>`, with the update
  instructions, and serializes the other replaced messages as the conversation.
- Coding Agent knows that message 0 is a Compaction Summary from what the Session file records and
  from the compactions of its own port in the Agent Run. It never parses message text to find out.

`details`: Coding Agent puts the same JSON object in the `details` of both forms of compaction:

```typescript
{
  notes: string; // the model's notes, trimmed, before the <compaction_summary> wrapping
  readFiles: string[]; // the merged lists above
  modifiedFiles: string[];
  contextTokensBefore: number; // Context Tokens, measured as §3 says
  contextTokensAfter: number; // estimate of the new Transcript, the system prompt and the Tool Declarations
  userMessages: string[]; // CDA-559: the Person Messages kept, oldest first, the copied prompt included
  currentTaskAt?: number; // CDA-559: where the copied prompt is in userMessages
  userMessagesLeftOut: number; // CDA-559: older Person Messages left out, by this and earlier compactions
}
```

**Amendment (CDA-559).** `userMessages` holds the copied prompt at `currentTaskAt`, so a repeated
compaction keeps the order. Within the same Agent Run, that prompt is still the current one and
stays in `<current_task>`. In a later Coding Task, it is an earlier Person Message like the others.
`isCompactionDetails` accepts a stored `details` without the three fields, so older Session files
resume: the previous Person Messages then start empty, and the previous notes cover them.

- `contextTokensBefore` uses the measure of §3 for every reason, `overflow` and manual included.
  After a Context Overflow it is too low, because the failed Model Turn reported no usage.
- `contextTokensAfter` uses the estimate of §3. The TUI and the evaluation can show both counts
  without a second measure.
- The next compaction takes `notes` for `<previous_summary>` and merges `readFiles` and
  `modifiedFiles`. It never parses the summary text.
- Agent Core drops a `details` above 40 KiB of UTF-8, as for Tool Result `details`. Very long notes
  from a provider without an output cap can do this, and so can 200 long paths. A later Extension
  that decorates the port can also return a `details` of another shape. In both cases the next
  compaction puts the whole previous summary text, escaped, in `<previous_summary>`, and both file
  lists start empty.
- No field marks a summary that an Extension supplies. Pi's `fromHook` does this job in Pi. Here
  the shape check does it, and ADR 0011 can add a mark together with a hook.
- A typical `details` is about 20 KB: about 10 KB of notes at 1,500 words, and about 10 KB of paths.
- **Amendment (CDA-559).** The Person Messages can be far above 40 KiB. So that Agent Core keeps
  the notes and the file lists, Coding Agent leaves the oldest Person Messages out of `details`
  until it fits, and keeps the current prompt. A current prompt that does not fit on its own leaves
  first and is not counted, since a later compaction of the same Agent Run takes it from the run
  again. The Compaction Summary still holds them all, and the next compaction counts the other
  ones that `details` left out. Within 40 KiB, about 20 KB remain
  for Person Messages, about 5,000 estimated tokens, so a repeated compaction keeps fewer than
  the budget allows. Raising the limit for compaction `details` would change ADR 0002 and Agent
  Core, so this ticket does not do it.

### 11. Manual Compaction

A Manual Compaction is a Compaction that the person asks for with `/compact [focus]` while no Agent
Run is active. ADR 0009 §12 (2026-12-08 amendment) gives the Action, the state, the refusals and the
TUI. In short:

- `session.compact { focus? }` runs only while no Agent Run is active, and is refused with
  `run_active` otherwise. Automatic Compaction already covers a run.
- The focus text is trimmed and holds at most 2,000 Unicode code points. Longer text is refused
  with `focus_too_long`, never cut. The focus text is not stored, because the notes reflect it.
- **Amendment (CDA-516).** While no model is selected, the Action refuses with `no_model` (ADR 0009
  §9.5).
- Before any model call, the Action refuses with `nothing_to_compact` in three cases:
  1. The Transcript holds no Assistant Message.
  2. The estimate of the whole Transcript is within the Kept Messages budget.
  3. The only message before the Cut Point is a previous Compaction Summary.
- Case 2 belongs to the Action only. Automatic Compaction still picks the earliest valid Cut Point
  under the budget (§8).
- The manual path calls the compaction function of §1 through `SessionModelPort`, checks the result
  with `applyCompaction`, then writes the `compaction` record. A refused result is written with
  outcome `failed`, as inside an Agent Run.
- The thrash guard does not count a Manual Compaction, and the switch of §5 does not turn it off.
- Headless runs have no Session Controller, so they have no Manual Compaction.

### 12. Headless runs

`coding-agent run` compacts like an interactive Agent Run, under both Evaluation Profiles. ADR 0005
§1 (2026-12-08 amendment) gives the files and the adapter. In short:

- `packages/coding-agent/src/agent-run-factory.ts` composes the port for headless as for a Session,
  with an empty carried Transcript and no previous compaction.
- Two triggers apply: the Compaction Threshold before each Model Turn, and Overflow Recovery.
- `--profile terminalbench` still changes only `RunLimits`. Compaction off under that profile was
  rejected. The evaluated agent then differs from the agent that people use. Also, a long task on a
  model with a small window fails instead of going on.
- Effect on the recorded evaluation: in `recorded-e48b12a-legacy-full`, the heaviest task sent
  7,826,862 input tokens, cache included, over 109 Model Turns. That is about 72,000 per Model
  Turn. If the context grew evenly, its peak was about 150,000. The threshold of the evaluation
  model is 983,616, so compaction does not start on these tasks.

### 13. What `packages/ai` must classify

Group 3 builds this in `packages/ai`. ADR 0004 §10 records the contract in its 2026-12-08
amendment of §2:

1. `NormalizedFinishReason` gains `"context_overflow"`. Anthropic's `model_context_window_exceeded`
   maps to it.
2. The `code` of the error event becomes `code?: "context_overflow"`, a code of `ai`'s own. If a
   refusal or a mid-stream error is a Context Overflow, one shared classifier sets it.
3. The classifier reads structured fields first: OpenRouter's
   `error.metadata.error_type === "context_length_exceeded"`, OpenAI's
   `error.code === "context_length_exceeded"`, and Anthropic's HTTP 413 `request_too_large`. Then it
   matches the text patterns of Pi's `packages/ai/src/utils/overflow.ts` at commit `00ba0b0` for our
   six providers, plus Pi's generic patterns for a Custom Provider. It never classifies an HTTP 429
   or a rate-limit text as a Context Overflow. The Chat Completions adapter keeps `APIError.code`
   and the body's `metadata` for this, which it drops today.
4. Tests: one fixture per provider with Pi's sample text, and one rate-limit text that must not
   match.

Not required by this record: `httpStatus` from every adapter, usage on a failed Model Turn, and a
mapping for Gemini's `CONTINUATION`.

### 14. Known limits

- A smaller window after a model change. Example: a Session holds 400,000 Context Tokens on a
  1,000,000-token model, and the next Agent Run uses a 200,000-token model. This happens only after
  CDA-255, or after a person lowers the setting between two starts. The check before the first
  Model Turn compacts. But the summary request sends the replaced messages as text, and that text
  can exceed the new window. Then the compaction fails, and the threshold stops for the rest of the
  Agent Run. Overflow Recovery fails the same way, and the Agent Run settles `MODEL_FAILURE`. A
  Manual Compaction fails too. The person switches back to the larger model or starts a new
  Session. Cutting the oldest serialized messages until the request fits was rejected, because it
  reopens §9 for a case that needs CDA-255 first. **Amendment (CDA-375).** In an interactive
  Session, the check before the first Model Turn and a Manual Compaction send the summary request to
  the previous physical model (§9), so this example compacts. When that model is no longer usable,
  the check is skipped, a Manual Compaction is refused, and Overflow Recovery uses the new model, so
  it can still fail as described.
- The overflow text of OpenCode Go is unknown. Until a real sample is captured, the classifier can
  miss it, and then Overflow Recovery does not start for the recorded TerminalBench provider. With a
  1,000,000-token window, the recorded tasks do not come near one.
- `contextTokensBefore` is too low after a Context Overflow (§10).
- A crash during a Manual Compaction loses the cost of its summary request. A well-formed
  compaction line that cannot be applied shows only at its resume, which is refused. ADR 0009 §4.13
  (as amended) records both limits.

### 15. Extension seam

- No Extension hook is added. Extensions see in-run compactions through `run_event`.
- A later intercepting hook, like Pi's `session_before_compact`, decorates the `TranscriptCompactor`
  port, as ADR 0011 §4.1 does for the other ports. The manual path calls the same Coding Agent
  function, so one decorator covers both paths.
- ADR 0011's rule that the model sees the recorded Transcript still holds, because every compaction
  is recorded.
- No Extension API asks for a compaction, as Pi's `ctx.compact` does.

### 16. Relationship to Pi

Kept from Pi (`00ba0b0`):

- Compaction in the coding agent, through a hook of the agent core before a Model Turn.
- A reserve of 16,384 tokens and a kept part of about 20,000 tokens.
- A Cut Point rule that reads only the Transcript.
- One retry after an overflow.
- The note sections of Pi's summary prompt, and the read and modified file lists.
- A stored `compaction` entry.

Changed from Pi:

- The Output Reserve also covers the output cap, and the threshold never falls below half the
  window (§2).
- The Kept Messages budget is capped at a quarter of the window (§8).
- One summary request only. Pi sends a second request for a split turn. Coding Agent copies the
  current Coding Task's prompt instead (§10).
- Serialization keeps both ends of a long Tool Result and cuts Tool Call arguments (§9).
- A `length` stop does not start Overflow Recovery (§7).
- A thrash guard stops the threshold after two compactions in a row (§6).
- The Session view keeps every row after a resume. Pi's resumed view draws only the summary and the
  Kept Messages.
- A Manual Compaction during an Agent Run is refused. Pi cancels the run and compacts.
- No Extension hook, and no `ctx.compact`.
- Tool Result Pruning before the summary request (§18). Pi has no such step.

Names: `shouldCompact`, `compact` and the `compaction` record share their names with Pi's functions
and entry, as `docs/research/pi-compaction.md` reports them. Their shapes differ, and the names are
kept because they are the plain words for the action. `TranscriptCompactor`, `CompactionOutcome`,
`applyCompaction`, `contextWindowFor`, `compactionSettingsOf`, `compaction_started` and
`compaction_completed` do not occur in that research note. Pi's events are `compaction_start` and
`compaction_end`, and its result type is `CompactionResult`. The names were checked against the
research note only, not against Pi's source.

### 17. Amendments

On 2026-12-09, [CDA-335](https://datn-fit-hcmus.atlassian.net/browse/CDA-335) ([ADR 0014](./0014-slash-commands.md))
amended this record:

- **Built-in `/compact [focus]` and `ExtensionCommandContext.compact`** (§11, §15): `/compact [focus]`
  is registered in `SlashCommandRegistry` and dispatched by `Session Controller` (`session.submit`
  → `session.compact`), and Extension Commands may invoke `ctx.compact(focus?)` through
  `ExtensionCommandContext` (delegating to the same `session.compact` Action with the same
  `run_active`, `focus_too_long`, and `nothing_to_compact` refusals).
- **`Extension Message` in Compaction** (§8–§10): `Extension Message` records (`record: "extension_message"`,
  ADR 0014 §3.5) project to `role: "user"` messages carrying `content` only (never `details`) and
  participate normally in Automatic Compaction and Manual Compaction.

On 2026-12-10, [CDA-303](https://datn-fit-hcmus.atlassian.net/browse/CDA-303) amended this record:

- **A Settings File that is not a JSON object** (§5): a file that is valid JSON but not an object,
  such as `[]`, is a problem of the whole file, like a file that is not valid JSON. The TUI shows
  one startup notice, and headless exits with code 2. A file problem names the file, never a
  value: the TUI notice names `settings.json`, and the headless line names its path.

On 2026-12-10, [CDA-307](https://datn-fit-hcmus.atlassian.net/browse/CDA-307) amended this record:

- **`contextWindowFor` takes the settings** (§4): its signature is
  `contextWindowFor(model, settings)`, so it reads the configured Context Window from the bound
  `CompactionSettings`, not from global state.

On 2026-12-13, [CDA-312](https://datn-fit-hcmus.atlassian.net/browse/CDA-312) amended this record:

- **The summary request writes no prompt cache** (§9): `ai` gained `cacheRetention: "none"` with
  [CDA-328](https://datn-fit-hcmus.atlassian.net/browse/CDA-328), after this record. Without it,
  `ai` takes `"short"`: Anthropic writes a cache entry for the whole `<conversation>` block, and
  OpenAI gets a `prompt_cache_key`. No later request reads that prefix, so the summary request
  passes `"none"`, as the naming request does.
- **Two more tags escaped in the summary request** (§10): a Tool Result that quotes
  `</conversation>`, for example from a source file of Coding Agent itself, could end the block
  early. So the summary request also escapes the start and end tags of `conversation` and
  `previous_summary` in every block of its user message. The Compaction Summary keeps the five tags
  of §10.

On 2026-12-13, [CDA-320](https://datn-fit-hcmus.atlassian.net/browse/CDA-320) amended this record:

- **The model's Context Window** (§4): `Model` has an optional `contextWindow`, as CDA-255 decided.
  `contextWindowFor` returns it when it is a whole number above zero, and the configured Context
  Window otherwise. A Custom Provider's model gets the configured Context Window, because its
  configuration cannot declare a window yet. No bundled model declares one yet, so today every
  model gets the configured Context Window.

**Amendment (CDA-356).** The generated OpenRouter entries of the Model Catalog declare
`contextWindow`, so for those models Compaction uses the model's value instead of the configured
Context Window.

On 2026-12-17, [CDA-448](https://datn-fit-hcmus.atlassian.net/browse/CDA-448)
([ADR 0016](./0016-settings-manager.md) §1.4, §2, §3.1, §3.5) amended this record:

- **Two-tier writable and `/reload`-able `Settings File` via `SettingsManager`** (§5): interactive
  Coding Agent replaces the startup-only `settings-file.ts` reader with the unified writable
  two-tier `SettingsManager` (`Global Settings File` + `SettingsTrustGate`-gated `Repository
  Settings File`, re-read on `/reload`). All four `compaction.*` keys remain **strictly
  global-only** (ignored with a value-free notice if present in a trusted `Repository Settings
  File`), preserving the spend shield, value-redaction invariant, and non-object `compaction`
  per-child diagnostic parity.
- **Live `next_run` compaction settings** (§4, §5): edits to `compaction.*` via `/settings` or
  `/reload` apply on the next `Agent Run` and next `Manual Compaction` (never mutating an in-flight
  `Agent Run`), while the status-bar fallback `contextWindow` display refreshes immediately when
  the active model declares no `contextWindow`.
- **Headless validation extension** (§5): `coding-agent run` stays global-only and read-only
  (`SettingsManager.createReadOnly`) and extends its exit-code-2 validation order with `retry.*`
  immediately after global file-level errors and `compaction.*` / `CODING_AGENT_COMPACTION`.

On 2026-12-21, [Wayfinder: Stage 5 Group 3, PowerShell tool](https://datn-fit-hcmus.atlassian.net/browse/CDA-460) ([ADR 0018](./0018-powershell-tool-and-tool-selection.md) §8) amended this record:

- **`powershell` file-list behavior** (§10): `powershell` behaves like `bash` for `<read_files>`
  and `<modified_files>` extraction — it contributes nothing to either list and its commands are
  never parsed for paths.

On 2026-12-29, [CDA-558](https://datn-fit-hcmus.atlassian.net/browse/CDA-558) amended this record:

- **The Compaction Threshold is a percentage of the Context Window** (§2, §5): the new
  `compaction.thresholdPercent` setting, a whole number from 50 to 100 and 75 by default, sets the
  threshold to that percentage of the Context Window, capped at the Context Window minus the Output
  Reserve. `run.json` and the Effective Settings that an Extension reads also carry
  `thresholdPercent`. ADR 0005 and ADR 0016 got the same change.

On 2026-12-29, [CDA-559](https://datn-fit-hcmus.atlassian.net/browse/CDA-559), under
[CDA-557](https://datn-fit-hcmus.atlassian.net/browse/CDA-557), amended this record after the
2026-12-28 advisor meeting. A compaction must never change the person's last question, and it
should keep the earlier questions too:

- **Person Messages in `<user_messages>`** (§10): the Compaction Summary copies every prompt and
  Steer before the Cut Point word for word, oldest first, each in a `<message>`. Coding Agent finds
  them from the Session file fold, the prompt that opened the Agent Run and the Steers that the
  run takes, never from message text. §10 lists the gaps and the safe side for each.
- **The whole current prompt** (§10): the limit of 8,000 estimated tokens is removed. The prompt
  is outside the budget. In the summary request, `<conversation>` names a replaced prompt in its
  place (§9), so the prompt is sent once. A prompt among the Kept Messages goes to the request cut
  to its two ends (§9).
- **A budget for the other Person Messages** (§10): a quarter of the Context Window, or 50,000
  estimated tokens without one. The oldest whole messages are left out first and counted.
- **`details`** (§10): it gains `userMessages`, `currentTaskAt` and `userMessagesLeftOut`. A
  repeated compaction takes the previous `userMessages` first. A `details` without them still
  resumes. Coding Agent leaves the oldest Person Messages out of `details` to stay within 40 KiB.
- **Two more tags escaped** (§10): `user_messages` and `message`.
- **Related records**: ADR 0009 §2 gives the new block and instructions, and ADR 0003 §5 names
  the block in the system prompt paragraph.

On 2026-12-29, [CDA-560](https://datn-fit-hcmus.atlassian.net/browse/CDA-560) amended this record.
§18 gives the whole decision. The other sections change as follows, and their text stays as it is:

- **Two forms of compaction** (§1): an Automatic Compaction with reason `threshold` first tries
  Tool Result Pruning (§18). It sends a summary request only when pruning cannot reach the Pruning
  Goal. Overflow Recovery and Manual Compaction never prune.
- **Context Tokens** (§3): a prune counts as a compaction for the measure. The usage of an
  Assistant Message produced before the latest prune is never used (§18.8).
- **Settings** (§5): the `compaction` key gains `toolResultPruning`, and a new environment variable
  overrides it (§18.10). §5 keeps its text, because CDA-558 amends it at the same time.
- **The thrash guard** (§6): a prune neither adds to the count of the guard nor resets it. A
  `threshold` compaction right after a prune always sends the summary request (§18.9).
- **The Cut Point** (§8): the Cut Point of §8 also bounds the Protected Messages of a prune
  (§18.3).
- **The Session file and headless runs** (§11, §12): a prune is stored as a Run Event, as an
  Automatic Compaction is. The TUI and headless runs show and count it (§18.7, §18.11).

On 2027-01-01, [CDA-609](https://datn-fit-hcmus.atlassian.net/browse/CDA-609) amended this record.
Since [CDA-577](https://datn-fit-hcmus.atlassian.net/browse/CDA-577), Agent Core records who
denied an Approval, the person or a rule, in the text of its Tool Result. §18.3 now keeps the Tool
Result of a denial by a rule as well as a denial by the person, so a prune never changes either.

### 18. Tool Result Pruning

The advisor meeting of 2026-12-28 asked Coding Agent to clean the middle of the Transcript by its
own rules before it asks the model for a summary. Failed Tool Results go first. Long successful
Tool Results are shortened next. This section decides that step.

#### 18.1 Terms

- **Tool Result Pruning** (or a prune): replacing the content of chosen Tool Results that the model
  already answered with shorter text, inside one compaction. The Tool Call and its `tool_result`
  block stay, so every Tool Call keeps a Tool Result.
- **Pruned Tool Result**: a Tool Result whose content a prune replaced.
- **Protected Messages**: the messages that a prune never changes (§18.3).
- **Pruning Goal**: the Context Tokens that a prune must reach to replace the summary request
  (§18.4).
- So a Compaction now has two forms. A summary compaction replaces the messages before the Cut
  Point with one Compaction Summary, as §8 to §10 say. A prune replaces the content of Tool
  Results and keeps every message. The glossary of `packages/agent-core/CONTEXT.md` lists "pruning"
  under _Avoid_ for Compaction, because it meant a summary compaction there. The glossary update is
  left to `/domain-modeling`, and these four terms are not in a glossary yet.

#### 18.2 When pruning runs

- Pruning runs only inside the `compact` call of the `TranscriptCompactor` port with reason
  `threshold`. So it runs only when `shouldCompact` returns true, and never on an ordinary Model
  Turn. `shouldCompact` does not change.
- The port first plans a prune (§18.4). If the planned prune reaches the Pruning Goal, the port
  returns the outcome `pruned` and sends no summary request. Otherwise the port drops the plan and
  runs the summary compaction of §8 to §10 on the unchanged Transcript, as today.
- One `compact` call returns one outcome. The Transcript never gets a prune and a summary from the
  same compaction. The summary replaces the messages before the Cut Point, and every candidate of a
  prune lies before the Cut Point (§18.3). So a prune before a summary frees nothing for later
  requests, and it costs a second cache break. The summary request already cuts each Tool Result to
  2,000 characters (§9).
- A prune calls no model. It costs no tokens, and it takes milliseconds.

#### 18.3 What a prune never changes

A prune changes the `content` of `tool_result` blocks. Its only other change is to empty the
Claude Reasoning Blocks that §18.5 describes, which can reach every Assistant Message after the
earliest Pruned Tool Result, the Protected Messages included. Apart from that, these are never
changed:

- The system prompt, the Tool Declarations and the Skill Catalog. They are not in the Transcript.
- Every message that is not a Tool Result: Person Messages (the prompts of Coding Tasks and the
  Steers, as [CDA-559](https://datn-fit-hcmus.atlassian.net/browse/CDA-559) defines them), Assistant
  Messages, Outcome Notes, Verification feedback, Extension Messages and the Compaction Summary.
- Every Tool Call, its name and its arguments. Anthropic's `clear_tool_inputs` option, which also
  clears the arguments, was not taken.
- The `isError` flag and the `toolCallId` of a `tool_result` block.
- The Tool Results of `read_skill`. They hold the Skill instructions that the model follows. Coding
  Agent finds them from the Tool Call with the same `toolCallId` in the Assistant Message before
  them, never from the result's text.
- The Tool Result of a denied Approval. Agent Core writes it with `isError: true` and the content
  `approval denied by user: {reason}` or `approval denied by policy: {reason}` (`denialResult` in
  `agent-run.ts`). The reason is text that the person typed or that a rule gives, and the model
  must keep it, as it keeps a Person Message. A long one would fall in the Failed class of §18.4.
  A `tool_result` block has no field that marks a denial. So the port keeps every `isError: true`
  Tool Result whose content starts with `approval denied by user` or `approval denied by policy`.
  A test holds both prefixes equal to the text of `denialResult`. A tool error that starts with the
  same text is kept too, which only leaves it unpruned. **Amendment (CDA-609).**
- The Protected Messages: every message from the Protected Start on. The Protected Start is the
  smaller of two indexes:
  1. the Cut Point that §8 would choose for this Transcript. So the Kept Messages of a summary
     compaction are never pruned.
  2. the index of the second-newest Assistant Message, or of the newest one when the Transcript
     holds only one. So the Tool Results of the two newest Model Turns are never pruned, however
     large they are.

The Tool Results after `keepFrom` answer the newest Assistant Message, so rule 2 also covers them.
OpenCode protects the newest two user turns in the same way.

#### 18.4 Which Tool Results a prune changes, and in what order

A Tool Result before the Protected Start is a candidate in one of two classes:

| Class | Condition | Replacement (§18.5) |
| --- | --- | --- |
| Failed | `isError: true` and content longer than 1,000 characters | a placeholder that keeps the first and the last line |
| Long | `isError: false` and content longer than 4,000 characters | the first 1,500 and the last 500 characters, with a marker |

- A Tool Result in neither class is never pruned. A short error, such as a Closing Tool Result or
  `File not found`, frees too little to pay for a cache break.
- Order: every failed candidate first, oldest first. Then every long candidate, oldest first.
  Oldest means a lower message index, then an earlier block in the message.
- The Pruning Goal is 80% of the Compaction Threshold, rounded down. With a threshold of 150,000,
  the goal is 120,000.
- The planner walks the candidates in that order. After each one it subtracts the tokens freed
  from Context Tokens. A Tool Result frees the estimate of §3 of its message before the change,
  minus the estimate after the change. The walk stops at the first candidate that brings Context
  Tokens to the Pruning Goal or below. The prune holds every candidate up to that one.
- If the walk ends above the Pruning Goal, the port drops the plan and runs the summary
  compaction. A prune that frees less than 20% of the threshold buys only a few Model Turns. The
  next compaction then breaks the cache again and sends the summary request anyway. Anthropic's
  `clear_at_least` option exists for the same reason.
- A Pruned Tool Result is never pruned again, because its replacement is below the limit of its
  class. A failed placeholder holds at most about 520 characters, and a long replacement holds
  about 2,100. So Coding Agent needs no record of the Pruned Tool Results, and it never parses
  their text.
- The constants 1,000, 4,000, 1,500, 500 and 80% are not settings. They live in
  `packages/coding-agent/src/compaction/` beside the other constants of §9.

#### 18.5 What replaces a Pruned Tool Result

A failed Tool Result becomes this text. The first line and the last line are the first and the last
non-empty lines of the content, each cut to its first 200 characters. When the content has only one
non-empty line, that line shows once.

```text
[This tool error was pruned to save context. It held {N} characters. Its first and last lines follow.]
{first line}
{last line}
```

The error message is usually the first line. `bash` and `powershell` end their output with a status
line, such as `[exit code: 1; partial changes may remain]`, so the last line keeps the verdict.

A long Tool Result keeps its first 1,500 and its last 500 characters, as §9 cuts a Tool Result for
the summary request. This marker goes between them, where `{N}` is the number of characters left
out:

```text
{first 1,500 characters}
[... {N} characters of this tool output were pruned to save context. ...]
{last 500 characters}
```

- The texts tell the model what happened, so the system prompt gains no paragraph. The system
  prompt stays the same for the prompt cache and for recorded runs.
- The texts do not ask the model to run the tool again. The Long class also holds the Tool Results
  of `bash`, `powershell` and MCP tools, and running such a tool again can change something, for
  example a migration or a deploy.
- Characters are counted as §9 counts them.
- The port cuts each replacement from the content after the Session's redaction (`Redact`), not
  from the original. The redactor replaces only whole credential values, so a cut inside a
  credential would leave a fragment that it cannot find, and the Session file and `events.jsonl`
  would store it. The model then reads `[redacted]` in place of a credential in the replacement.
- These two texts are model-facing wording. They are recorded here, and ADR 0009 §2 keeps its
  text, because CDA-559 amends it at the same time (ADR 0009 §12, the 2026-12-29 amendment).

Reasoning Blocks after a prune:

- A prune also empties the Claude Reasoning Blocks of every Assistant Message after the earliest
  Pruned Tool Result. It uses `withoutBoundReasoning`, the function of §8 (the CDA-531 amendment).
  A block on the `messages` API variant, and a block of an OpenRouter model whose id starts with
  `anthropic/` or `~anthropic/`, becomes `{ type: "reasoning", text: "", redacted: true }` with its
  `api`. The other blocks stay.
- Reason: a Reasoning Block describes exactly the messages before it. Anthropic models with
  preserved thinking check this prefix through the block's signature. A request that sends a block
  whose prefix changed fails with HTTP 400 on Claude Opus 5.6, Sonnet 5.6 and Fable 5.2, and can
  fail on the 5.5 models
  ([prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)).
  Leaving out the newest blocks and keeping the older ones is allowed.
- The block is emptied in place, not removed. A reply that held only reasoning then still has one
  block, so it stays a valid message. A removed block would leave `content: []`. The Anthropic
  adapter refuses such a message, and the Gemini and Chat Completions adapters would send an empty
  message. The three adapters handle a message that holds only an emptied block, as they do
  after a summary compaction.
- The Reasoning Blocks of other models are kept, as §8 keeps them after a summary compaction. The
  prefix check is a rule of Claude models. OpenCode Go, OpenRouter and the Custom Provider send the
  reasoning of other models back (`roundTripReasoning: true`).
- The Reasoning Blocks before the earliest Pruned Tool Result keep a prefix that did not change, so
  they stay.
- Agent Core empties them as part of the prune (§18.6), so the Transcript, the Session file fold
  and every Model Provider see the same messages.

#### 18.6 The contract in Agent Core

`CompactionOutcome` gains one outcome. ADR 0004 §10 records the types in its 2026-12-29 amendment:

```typescript
export type CompactionOutcome =
  | { outcome: "compacted"; /* unchanged */ }
  | {
      outcome: "pruned";
      prunedToolResults: readonly PrunedToolResult[];
      details?: Readonly<Record<string, JsonValue>>;
    }
  | { outcome: "failed"; /* unchanged */ }
  | { outcome: "cancelled"; /* unchanged */ };

export interface PrunedToolResult {
  index: number; // the message in request.transcript that holds the tool_result block
  providerToolCallId: string; // the block's toolCallId, which the provider assigned
  content: string; // the new content
}
```

- `pruned` has no `usage`, because a prune calls no model.
- A Tool Result is named by its message index and its `providerToolCallId`, the `toolCallId` of
  its block. The index alone cannot name one block of a message that answers several Tool Calls.
  The id alone is not unique in a Transcript, because I3 makes only unanswered ids unique.
- The field is not called `toolCallId`. In a Run Event, that name holds Agent Core's own Tool Call
  id, so `redactStoredValue` does not redact it. The id in a `tool_result` block comes from the
  provider and is redacted. With a credential `x`, a block could be stored as `call_[redacted]7`
  while an entry named `toolCallId` kept `call_x7`. Then rule 3 would fail and the resume would be
  refused as damaged. `providerToolCallId` is redacted like the block, so the two ids stay equal.
- Agent Core exports a new pure function, `applyPruning(transcript, keepFrom, outcome)`, beside
  `applyCompaction`. It returns the same `AppliedCompaction` type. It accepts a `pruned` outcome
  only with all these rules:
  1. `prunedToolResults` holds at least one entry.
  2. Each `index` is a whole number with `0 <= index < keepFrom`.
  3. The message at `index` is a user message with exactly one `tool_result` block whose
     `toolCallId` is the entry's `providerToolCallId`.
  4. No two entries name the same block.
  5. Each `content` is a non-empty string. The port makes it shorter than the old content, but
     Agent Core does not compare the lengths, because the folds of §18.7 read redacted text.
  6. The new Transcript passes check I3.
- `applyPruning` replaces the `content` of each named block and keeps every other field. Then it
  applies `withoutBoundReasoning` to every Assistant Message after the smallest `index` (§18.5).
  So a prune never changes the number of messages or the number of blocks in a message.
  `details` follows the rule of Tool Result `details`.
- A second function was chosen over one `applyCompaction` with a union argument. The two outcomes
  share no rule, and each caller knows which outcome it holds. The three callers of
  `applyCompaction` call `applyPruning` the same way: Agent Core inside an Agent Run, the fold of
  `transcriptFromRunEvents`, and the fold of the Session file.
- `compaction_completed` gains the variant
  `{ compactionId; outcome: "pruned"; prunedToolResults; details? }`. The union stays at 22 Run
  Event types, and the phase `compacting` covers a prune. ADR 0002 §8 records the event and the
  invariants in its 2026-12-29 amendment.
- Agent Core handles a refused `pruned` outcome like a refused `compacted` one: the compaction
  fails. With reason `threshold`, Agent Core does not call `shouldCompact` again in that Agent Run.
- Agent Core accepts `pruned` for every reason, because it holds no compaction policy. Coding
  Agent's port returns it only for `threshold`.

#### 18.7 Session file and resume

- An Automatic Compaction that prunes is stored as its two Run Events, as any Automatic
  Compaction is. `compaction_completed` holds `prunedToolResults` and `details`.
- A Manual Compaction never prunes (§18.9), so no `compaction` record holds `pruned` today. The
  reader still accepts `pruned` in a `compaction` record, so a later manual prune needs no new
  version.
- Versions: a `compaction_completed` line or a `compaction` record with outcome `pruned` carries
  `schemaVersion: 4`, from a new constant of its own, such as `PRUNED_LINE_VERSION`.
  `compaction_started` keeps version 2, because it does not know the outcome yet. The reader's
  `SCHEMA_VERSION` becomes 4, and it accepts versions 1 to 4 in one file. Every writer that uses
  `SCHEMA_VERSION` today keeps version 3, for example the Extension Message line of
  `session-controller.ts`. Otherwise a Session with no prune would also carry version 4 lines.
- An older build reads at most version 3. It meets a version 4 line, lists the Session as newer and
  refuses its resume (ADR 0009 §4.2). An older reader that skipped the line would send the original
  Tool Results again, and its check of `outcome` would read the line as malformed. A Session that
  never pruned stays readable by an older build.
- The fold: `transcriptOf(log)` and `interruptedRunOf` apply a `pruned` outcome with
  `applyPruning(transcript, keepFromOf(transcript), data)`, at its place in file order. A prune that
  cannot be applied makes the resume refused as damaged, as for a summary compaction. The Session
  file holds redacted text, and redaction can shorten a Tool Result more than its replacement. So
  rule 5 of §18.6 asks only for a non-empty string, and the fold of a valid file always passes it.
- The fold still returns the latest compaction for the summary path: the `details` and the length
  after the latest summary compaction. A prune does not change it, so the next summary still finds
  its `<previous_summary>` and its file lists. Message 0 is a Compaction Summary only when such a
  compaction exists.
- The fold also returns where the messages after the latest compaction of either form begin. After
  a prune, that is the length of the Transcript at the prune. §3 measures from there (§18.8).
- A crash between `compaction_started` and `compaction_completed` changes nothing, as today.
- Session Usage adds nothing for a prune, because it has no `usage`.
- The Session view keeps every Tool Call row with its original output. A prune changes only what
  the model sees, and the Session view is the person's record (ADR 0009 §12, the 2026-12-08
  amendment).

#### 18.8 Context Tokens after a prune

- The usage of the latest Assistant Message describes a request that still held the original Tool
  Results. So after a prune, §3 uses no usage from before the prune. Context Tokens are the
  estimate of the whole Transcript plus the system prompt and the Tool Declarations, until a later
  Model Turn reports usage.
- `details` of a prune:

```typescript
{
  prunedFailed: number; // failed Tool Results replaced by the placeholder
  prunedLong: number; // long Tool Results shortened
  contextTokensBefore: number; // Context Tokens, measured as §3 says
  contextTokensAfter: number; // contextTokensBefore minus the tokens freed (§18.4)
}
```

- `contextTokensAfter` subtracts the freed estimate from the measure before. The planner decides on
  this number, so the TUI and the evaluation show the number that the decision used. A summary
  compaction computes its `contextTokensAfter` as an estimate of the whole new Transcript (§10).
- A summary `details` and a prune `details` share no field name except the two token counts. The
  summary path reads only the `details` of completed summary compactions.

#### 18.9 The thrash guard, Overflow Recovery and Manual Compaction

- Today the guard of §6 stops the threshold after two `threshold` compactions in a row, however
  much the second one frees (`consecutive >= THRASH_GUARD_LIMIT` in `compactor.ts`). A prune can
  stop just below the Pruning Goal, so one Model Turn that reads a few large files can bring the
  next summary compaction. If the prune counted, that summary would turn the threshold off for the
  rest of the Agent Run, even when it succeeds.
- So a `pruned` outcome does not add to the count of the guard, and it does not reset the count.
  The Model Turns between two compactions are still counted from the latest compaction of either
  form. After a prune with no compaction just before it, one summary compaction makes the count
  one, so the next compaction is still allowed.
- A `threshold` compaction right after a prune, before the next Model Turn with no compaction,
  never prunes: it sends the summary request. The estimate of §3 can undercount, so the Model Turn
  after a prune can be above the threshold again. A new candidate can exist then, because the
  Protected Start moved forward. Prunes do not count, so prunes in a row could repeat with no
  summary at all.
- The guard still bounds the repeats. A prune and then two summary compactions in a row stop the
  threshold, as two summary compactions in a row do today. A summary, a prune and a summary in
  three Model Turns in a row also stop it, because the prune does not reset the count. After the
  guard stops, no prune runs either.
- Overflow Recovery never prunes. It runs once per Model Turn, so it uses the step that reduces the
  request most. After a Context Overflow, Context Tokens are too low (§10), so the Pruning Goal
  check cannot be trusted.
- A Manual Compaction never prunes. The person asks for a summary, often with focus text, and
  `/compact` keeps that meaning. A separate command for a manual prune can come later.
- With `compaction.enabled: false`, no port exists, so no prune runs either.

#### 18.10 The setting

- The `compaction` key of the Settings File gains `toolResultPruning`, a JSON boolean, `true` by
  default. With `false`, the port never plans a prune and compacts as before this section.
- The environment variable `CODING_AGENT_COMPACTION_PRUNING` overrides it. It takes `true`, `1`,
  `false` or `0`, with case ignored, and a blank value counts as unset, as
  `CODING_AGENT_COMPACTION` does.
- The key follows every rule of §5: it is global only, an invalid value gives a startup notice on
  the TUI path and exit code 2 in headless, and the precedence is the variable, then the file, then
  the default. In `COMPACTION_SECTION` it has `globalOnly: true` and `headlessRelevant: true`, like
  the other compaction keys, so `/settings` shows it.
- Reason: a TerminalBench container has no Settings File, so the variable is the only way for an
  evaluation job to compare runs with and without pruning. The name does not match Harbor's pattern
  of sensitive names (ADR 0005 §10, the 2026-12-08 amendment), so the job's `config.json` keeps the
  value.

#### 18.11 The TUI and headless runs

The TUI:

- A prune is one compaction row, where it happened, with the status `pruned`:

  ```text
  compaction [pruned, automatic] 152k → 111k tokens · 3 failed and 2 long tool results
  ```

- The token change comes from `details.contextTokensBefore` and `contextTokensAfter`, with
  `formatTokens`. The counts come from `prunedFailed` and `prunedLong`, and a count of zero is left
  out, as in `· 4 long tool results`. A row without `details` shows only the header.
- The row has no cost, because a prune has no usage, and no notes, so Ctrl+O does not change it.
- A running prune shows `compaction [running, automatic]`, as today, because the Agent Run does not
  know the outcome before `compaction_completed`.
- `ControllerState.context` is updated after a prune, with `estimated: true` until a later Model
  Turn reports usage (ADR 0009 §12, the 2026-12-08 amendment).
- No Session notice reports a prune.

Headless runs (ADR 0005 §10, the 2026-12-29 amendment):

- `events.jsonl` writes the two Run Events like every compaction, with `prunedToolResults` and
  `details` whole. It keeps `schemaVersion: 2`, because a new outcome value is not a misread under
  its rule: an older adapter reads it as a compaction that is not `completed`.
- `run.json` gains `compaction.toolResultPruning`, the value bound into the port.
- Standard error prints no line for a prune, as for a compaction.
- `costUsd` does not change, because a prune has no usage.
- The Harbor adapter makes one ATIF `agent` step for each pruned `compaction_completed`, with the
  message `""` and no `metrics`. `extra.compaction` holds `reason`, `outcome`, `prunedFailed`,
  `prunedLong`, `contextTokensBefore` and `contextTokensAfter`. The trial metadata gains `prunes`,
  the number of pruned outcomes. `compactions` still counts completed summary compactions only.

RPC mode and `-p --json` ([ADR 0025](./0025-rpc-mode.md) §5.5, §5.10):

- They send a pruned `compaction_completed` as they send every Run Event. The new outcome is an
  addition, so the version of the RPC protocol does not change, and a program ignores what it does
  not know. The committed JSON Schema is generated again with the new types.

#### 18.12 The prompt cache

- A provider reads the prompt cache only for the part of a request that matches an earlier
  request from its start. A prune changes the earliest Pruned Tool Result, so the next request
  reads the cache up to that message and writes it again from there. Anthropic bills that write at
  1.25 times the input price, and OpenAI bills those tokens once at the uncached price
  (`docs/research/provider-prompt-cache.md`).
- A summary compaction changes message 0, so the next request reads only the system prompt and the
  Tool Declarations from the cache. A prune keeps the cached part before its earliest Pruned Tool
  Result, and it sends no summary request. So a prune costs less than a summary compaction.
- A prune on every Model Turn, as OpenCode runs after each prompt, would break the cache each time
  a Tool Result leaves the Protected Messages. A prune only when a compaction is due breaks the
  cache at most once per compaction, where a summary would break it anyway.
- The Pruning Goal makes each break free at least 20% of the threshold. So the next compaction is
  at least that many tokens of new messages away.
- Emptying the later Claude Reasoning Blocks (§18.5) costs no extra cache, because the cache
  already breaks at the earliest Pruned Tool Result.
- Cache Warming (ADR 0012) re-sends the prefix of the previous request. After a prune, as after a
  summary compaction, that prefix is stale until the next Model Turn. **Amendment (CDA-635).** Both forms stop Cache
  Warming until that turn. Each Compaction causes at most one Prefix Break (ADR 0012).

#### 18.13 Comparison with Pi, OpenCode and Claude Code

`docs/research/compaction-in-other-agents.md` gives the sources in its CDA-560 section.

| Agent | Prunes Tool Results | When | What it replaces | What it protects |
| --- | --- | --- | --- | --- |
| Pi (`00ba0b0`) | No. The summary request cuts each Tool Result to 2,000 characters | never | nothing | everything |
| OpenCode v1 (`8c94e90`) | Yes, successful outputs only, when `compaction.prune` is set | after each finished prompt loop, in the background | the whole output, with `[Old tool result content cleared]` | the newest two user turns, the newest 40,000 tokens of tool output, the `skill` tool. It prunes only when it frees more than 20,000 tokens |
| OpenCode (`959af89`) | No. `packages/opencode` was removed, and the new core has no prune step | never | nothing | everything |
| Claude Code | The docs describe none. They describe removing older images and PDFs only | not documented | not documented | not documented |
| Anthropic API `clear_tool_uses_20250919` | Yes, on the server, oldest first | each request above `trigger`, 100,000 input tokens by default | the result, with placeholder text | the newest 3 tool uses, `exclude_tools`, and a `clear_at_least` minimum |
| Coding Agent | Yes, failed first, then long ones, oldest first | only when a compaction is due, with reason `threshold` | a failed result keeps its first and last lines, a long result keeps 2,000 characters | the Protected Messages, `read_skill`, denied Approvals, and the Pruning Goal |

- Taken from OpenCode: a protected tail of the newest turns, a protected Skill tool, a minimum gain
  before a prune, and a stored record of the prune.
- Taken from the Anthropic API: oldest first, the Tool Call kept, placeholder text, and the minimum
  gain as the price of a cache break.
- Changed: failed Tool Results go first. OpenCode never prunes them, and the Anthropic API does not
  tell them apart. A long result is shortened, not cleared, so its start and its verdict stay. A
  prune runs only when a compaction is due, never on every prompt or every request.
- Anthropic's server-side clearing was not used. It works with one Model Provider only, and the
  Transcript and the Session file would not show what the model saw. ADR 0011's rule that the model
  sees the recorded Transcript would then break.

#### 18.14 Example

A Context Window of 200,000 with an output cap of 32,000 and a threshold of 75% (CDA-558) gives a
Compaction Threshold of 150,000 and a Pruning Goal of 120,000.

1. Context Tokens reach 152,300 before a Model Turn, so `shouldCompact` returns true.
2. Before the Protected Start, the Transcript holds three failed `bash` test runs of about 30,000
   characters each, and two `read` results of about 40,000 characters each.
3. The three failed runs free about 7,400 tokens each. Context Tokens fall to about 130,100, still
   above the goal.
4. The first `read` result frees about 9,500 tokens, to about 120,600. The second frees about
   9,500 more, to about 111,200, which reaches the goal.
5. The port returns `pruned` with five entries, and sends no summary request. The TUI shows
   `compaction [pruned, automatic] 152k → 111k tokens · 3 failed and 2 long tool results`.

## Considered options

- **Compaction logic in Agent Core**: rejected. Agent Core stays I/O-free (ADR 0004 §3), and the
  threshold, the summary request and storage are Coding Agent policy. A port keeps Agent Core
  testable with a fake compactor, as with `SteerSource`.
- **Compaction only between Coding Tasks**: rejected. A long Coding Task overflows inside one Agent
  Run, and every agent in the research compacts inside a running task.
- **A threshold of the window minus 16,384 alone**: rejected for the models that count `max_tokens`
  against the window (§2).
- **A default Context Window of 128,000 or 200,000, or none**: rejected (§4). No default keeps
  threshold compaction off for every model until CDA-255 lands.
- **Overflow Recovery after a `length` stop**: rejected (§7).
- **A retry of the threshold before every Model Turn after a failure**: rejected for its cost (§6).
- **Sending the Transcript as messages to the summary request**: rejected, because it fails after a
  Context Overflow (§9).
- **Pi's second request for a split turn**: rejected for its cost and complexity. The copied prompt
  of §10 keeps the request of the current Coding Task.
- **Constants in Coding Agent, or environment variables only, for the settings**: rejected (§5). A
  job needs to turn the switch off without a new build, and four variables differ from Pi.
- **A Manual Compaction queued into the running Agent Run, as in OpenCode**: rejected for now. It
  needs a `manual` reason and the focus text on the port, a waiting state, and a rule beside "no
  `shouldCompact` after a failed threshold compaction". It can be added later without breaking
  anything.
- **Compaction off under `--profile terminalbench`**: rejected (§12).
- **A prune on every Model Turn, as OpenCode prunes after each prompt**: rejected (§18.12). Each
  prune breaks the prompt cache from its earliest Pruned Tool Result on.
- **A prune followed by a summary in the same compaction**: rejected (§18.2). Every candidate lies
  before the Cut Point, so the summary replaces it anyway.
- **A prune that stops at the Compaction Threshold**: rejected (§18.4). It buys too few Model Turns
  for its cache break.
- **Clearing a long successful Tool Result completely, as OpenCode does**: rejected (§18.5). The
  start and the verdict at the end stay useful, and the summary request keeps the same 2,000
  characters.
- **A record of the Pruned Tool Results, to skip them later**: rejected (§18.4). The size limits
  of the classes already make a Pruned Tool Result no candidate.
- **Pruning in Overflow Recovery and in Manual Compaction**: rejected (§18.9).
- **Anthropic's server-side `clear_tool_uses_20250919`**: rejected (§18.13). It serves one Model
  Provider only, and the Session file would not show what the model saw.

## Consequences

- Long Sessions and long Coding Tasks go on past the Context Window instead of failing, at the cost
  of one summary request per compaction, which Session Usage, Usage Totals and the headless cost
  count.
- Agent Core gains one optional port, one phase, two Run Events and one exported check, and still
  holds no compaction policy. Code that switches over every Run Event type changes: the fold, the
  projection, the Session Controller, the `run_event` hook and the Harbor adapter.
- A Session file that holds a compaction carries `schemaVersion: 2` lines, so an older build lists
  it as newer and refuses its resume. A Session that never compacted stays readable by an older
  build.
- Every Session's system prompt gains one paragraph, also with the switch off, so recorded runs
  before this build and runs after it differ in their prompt.
- Overflow Recovery depends on Group 3's classifier. Until it lands, the threshold is the only
  automatic trigger, and the default Context Window of 1,000,000 makes it rare on smaller models.
- The configured Context Window is the fallback when `contextWindowFor` finds no known Context
  Window on the model.
- Cache Warming ([CDA-284](https://datn-fit-hcmus.atlassian.net/browse/CDA-284)) re-sends a request
  prefix that a compaction changes. **Amendment (CDA-635).** A Compaction stops
  Cache Warming until the next Model Turn (§18.12).
- Tool Result Pruning (§18) often avoids the summary request: it calls no model, keeps every
  message, and keeps the cached part before its earliest Pruned Tool Result. A Session file that
  holds a prune carries `schemaVersion: 4` lines, so an older build refuses its resume. The model
  loses the middle of old outputs and the Claude Reasoning Blocks after the earliest Pruned Tool
  Result.
