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
  Reasoning Block text.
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
- Coding Agent copies a prompt of at most 8,000 estimated tokens only. The notes cover a longer
  prompt.
- Steers are not copied. The instructions tell the model to keep the constraints that Steers set.
- A Manual Compaction between Coding Tasks has no current Coding Task, so it copies nothing.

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
the prompt, the paths and the focus text. In the summary request, it also escapes `conversation`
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
}
```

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
  prefix that a compaction changes. How warming behaves right after a compaction is still open.
