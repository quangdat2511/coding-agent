# CDA-288: Compaction in Claude Code, Codex, Gemini CLI and OpenCode

## Snapshot and scope

This note compares four agents with Pi, which is the baseline. It lists only the differences that
could change a decision ticket of map CDA-286. It decides nothing.

All sources were read on **2026-12-07** at these pins:

- **Pi**: [`docs/compaction.md` at `00ba0b0`][pi]. This is the baseline. Line numbers below refer
  to this file.
- **Codex**: `openai/codex` at commit `e4bc8b4`.
- **Gemini CLI**: `google-gemini/gemini-cli` at commit `8ba1fdb`. Gemini CLI calls compaction
  "compression".
- **OpenCode**: `anomalyco/opencode` at commit `959af89`. The old `sst/opencode` name redirects
  there.
- **Claude Code**: closed source. The official docs at `code.claude.com/docs/en/<page>.md` and the
  official changelog, whose top entry was 2.1.337.

The three open-source agents were read as source code. Claude Code facts come only from its docs.
A point marked "(docs silent)" means the docs do not say.

## Question

Where do Claude Code, Codex, Gemini CLI and OpenCode compact differently from Pi in a way that would
change a decision of this map? The note covers the trigger and its threshold, compaction inside one
Agent Run, what is kept word for word, the summary wording, a manual command and its focus
instructions, recovery from a context overflow, how the interface shows a compaction, and behaviour
in headless runs.

## Short answer

- **Where compaction lives.** All four agents compact inside a running task, before the next model
  request. None compacts only between Coding Tasks. Claude Code adds idle compaction between tasks.
- **Threshold.** Pi keeps a fixed 16,384 tokens free. Codex compacts at 90% of the window, Gemini
  CLI at 50%, and OpenCode keeps 15% free with a 16,000-token minimum. Claude Code compacts about
  33,000 tokens below an "auto-compact window" that can be smaller than the model's window.
- **Overflow.** OpenCode and Claude Code compact and retry after a provider overflow, like Pi. Codex
  and Gemini CLI do not retry. They stop with an error. OpenCode does not compact after a length
  stop. It asks the model to continue instead.
- **Summary request.** Pi sends the history as serialized text. The other four send the
  conversation as it is and append the summary instruction, so the request reads the prompt cache.
- **What is kept.** Codex keeps only the user's own messages (20,000 tokens). Gemini CLI keeps the
  last 30% by characters. OpenCode keeps 15,000 tokens but turns them into plain text.
- **Storage.** Codex saves the whole replacement history. Gemini CLI saves no compaction at all.
  OpenCode saves a "running" record before the summary exists.
- **Manual command.** Only Claude Code takes focus instructions, like Pi. OpenCode lets a manual
  compaction run inside a running task. Codex refuses it while a task runs.
- **Interface.** Claude Code collapses the summary. OpenCode streams it in full. Codex and Gemini CLI
  show only a one-line notice.
- **Headless.** All four compact in headless runs. Only Claude Code reports it in its JSON stream.

## CDA-290: Where compaction lives

- **All four compact inside one task, before a model request.** Codex compacts in the middle of a
  turn when the model still needs to follow up ([`turn.rs`][cx-midturn]). Gemini CLI checks before
  every model request, and tool continuations are new requests ([`client.ts`][gm-trigger],
  [`useGeminiStream.ts`][gm-continue]). OpenCode checks before every step of the runner
  ([`llm.ts`][oc-auto]). Claude Code docs tell the user to compact at a break "instead of waiting
  for auto-compaction to trigger mid-task" ([prompt caching][cc-cache]). This supports the option
  of an Agent Core port called before a Model Turn.
- **Claude Code also compacts between tasks.** Idle compaction compacts a conversation of 200,000
  tokens or more after about 54 minutes idle, before its one-hour prompt cache expires
  ([changelog 2.1.299][cc-changelog], [env vars][cc-env]). This shows a between-task trigger can
  sit beside the before-Model-Turn one.
- **Run Events.** Codex emits a started and a completed item for each compaction
  ([`compact.rs`][cx-compact]). OpenCode publishes Started, Delta (summary text as it streams),
  Ended and Failed ([`compaction.ts`][oc-events]). Claude Code's SDK stream has one
  `compact_boundary` message with `trigger` and `pre_tokens` ([SDK reference][cc-sdk]). Gemini CLI
  emits one event, and only on success ([`client.ts`][gm-trigger]). This bears on how many Run
  Events a compaction needs and whether summary deltas are one of them.
- **Vocabulary.** Gemini CLI says "compression". The other three say "compaction". Claude Code calls
  its configurable limit the "auto-compact window" ([model config][cc-model]).

## CDA-291: When compaction starts

- **Threshold formula.** Each agent sets the trigger differently.

  | Agent | Starts when | Source |
  | :- | :- | :- |
  | Pi | context > window minus 16,384 | [Pi L29-35][pi] |
  | Codex | context reaches 90% of the window, hard cap at 95% | [`openai_models.rs`][cx-limit], [`context_window.rs`][cx-window] |
  | Gemini CLI | context reaches 50% of the model limit | [`chatCompressionService.ts`][gm-threshold], [configuration][gm-config] |
  | OpenCode | context reaches window minus the larger of 15% and 16,000 | [`compaction.ts`][oc-ceiling] |
  | Claude Code | about 33,000 below the auto-compact window (367K of 400K, 967K of 1M) | [model config][cc-model] |

  A share of the window grows with large windows. A fixed reserve does not. Claude Code's default
  window on 1M models is 400K, chosen for cost, not for fit. This supports a formula with a
  configurable window and either a share or a fixed reserve.
- **How tokens are measured.** OpenCode adds the provider's reported prompt tokens of the last
  response to an estimate of the text since then ([`compaction.ts`][oc-ceiling]). Gemini CLI uses
  the last reported prompt count, or an estimate when there is none
  ([`chatCompressionService.ts`][gm-threshold]). Codex uses the provider's total token usage
  ([`context_window.rs`][cx-window]). This supports "provider usage plus an estimate of the rest".
- **Overflow recovery.** OpenCode compacts and retries once per Agent Run, and only when no output
  has started ([`step.ts`][oc-overflow], [`llm.ts`][oc-retry]). Claude Code compacts after a
  context-limit error from the API ([hooks][cc-hooks]). Codex does not retry. It stops with "Codex
  ran out of room in the model's context window" ([`error.rs`][cx-error], [`turn.rs`][cx-overflow]).
  Gemini CLI estimates before sending. If the request will not fit, it does not send it and tells
  the user to run `/compress` ([`client.ts`][gm-trigger], [`useGeminiStream.ts`][gm-overflow]).
  OpenCode and Claude Code support Pi's one retry. Codex and Gemini CLI show a design without it.
- **Early length stop.** OpenCode does not compact after a length stop. It adds a "continue"
  message, at most twice, and then fails ([`llm.ts`][oc-length]). Codex and Gemini CLI were not
  checked for this case. Claude Code docs are silent. OpenCode is the one source that argues
  against Pi's length-stop recovery.
- **Loop guard.** Claude Code stops auto-compacting when the context refills to the limit several
  times in a row, with "Autocompact is thrashing" ([troubleshooting][cc-trouble]). After a summary
  that came out larger than the original, Gemini CLI only truncates tool output and does not call
  the summarizer again ([`chatCompressionService.ts`][gm-compress]).

## CDA-292: Cut Point and summary request

- **What is kept word for word.** Each agent keeps a different tail.

  | Agent | Kept beside the summary | Source |
  | :- | :- | :- |
  | Pi | newest 20,000 tokens of any messages, cut at a user or assistant message | [Pi L45][pi] |
  | Codex | only the user's own messages, newest first, up to 20,000 tokens. Assistant and tool content is dropped | [`compact.rs`][cx-keep] |
  | Gemini CLI | last 30% of the history by characters, cut at a user message that is not a tool result. Tool output past the newest 50,000 tokens of it is cut and saved to a file | [`chatCompressionService.ts`][gm-split] |
  | OpenCode | newest 15,000 tokens, sent as plain text inside one user message | [`compaction.ts`][oc-checkpoint] |
  | Claude Code | "the messages that compaction left unsummarized" (size docs silent) | [sessions][cc-sessions] |

  OpenCode keeps the tail as text, not as messages, so its tool calls lose their structure.
- **Summary request.** Pi serializes the history to text and turns off cache writes
  ([Pi L23, L278-291][pi]). Claude Code sends the system prompt, tools and history, then the
  instruction, so the request reads the prompt cache ([prompt caching][cc-cache]). OpenCode does the
  same and falls back to a text transcript only when the conversation does not fit
  ([`compaction.ts`][oc-request]). Codex and Gemini CLI also send the history as it is
  ([`compact.rs`][cx-compact], [`chatCompressionService.ts`][gm-compress]). This supports an option
  that sends the conversation unchanged and falls back to text.
- **Summary wording.** Codex asks for a short "handoff summary" and puts it in a user message that
  starts "Another language model started to solve this problem" ([prompt][cx-prompt],
  [prefix][cx-prefix]). Gemini CLI asks for an XML `<state_snapshot>`, then makes a second call that
  checks the snapshot for missing details. It follows the summary with a fake model reply ("Got
  it. Thanks for the additional context!") ([`chatCompressionService.ts`][gm-compress]). OpenCode
  uses a Markdown template and sends one reminder if the reply lacks its headings
  ([`compaction.ts`][oc-template]). A second call doubles the cost of each compaction.
- **Model and output cap.** OpenCode can use another model through a `compaction` agent. It gives
  the summary at least 32,000 output tokens and fails the compaction if the summary hits the limit
  ([`compaction.ts`][oc-model], [`compaction.ts`][oc-length-fail]).
- **File lists.** Pi appends mechanical read and modified lists ([Pi L200-204][pi]). OpenCode has the
  model write "Relevant Files", at most 15 ([`compaction.ts`][oc-template]). Claude Code re-reads up
  to five recently changed files after compaction, each up to 5,000 tokens
  ([context window][cc-window]). Codex keeps no file list.
- **Focus instructions.** Only Claude Code takes `/compact [instructions]`, like Pi. It also reads a
  "Compact instructions" section of CLAUDE.md ([costs][cc-costs]). Codex can replace the whole
  prompt through the `compact_prompt` setting ([`compact.rs`][cx-compact]).

## CDA-293: Session file storage and resume

- **Codex saves the whole replacement history.** Its compacted record holds the new history and the
  latest token usage, so a resume restores usage without reading back past the compaction
  ([`history/lib.rs`][cx-item]). Pi saves only a pointer, `firstKeptEntryId` ([Pi L140-163][pi]).
- **Gemini CLI saves no compaction.** The summary replaces the in-memory history only. A resume
  rebuilds the history from every recorded message ([`client.ts`][gm-swap],
  [`geminiChat.ts`][gm-resume]). A resumed long session therefore compacts again. This was read in
  code. No test was run.
- **OpenCode saves the start.** A compaction is a message with status `running`, `completed` or
  `failed`. At the next start, OpenCode settles `running` records that a crashed process left
  ([`llm.ts`][oc-stale]). This bears on whether the Session file records the start or only the end.
- **Redraw.** Codex redraws a saved compaction as "Context compacted" without the duration
  ([`compaction.rs`][cx-tui]). Claude Code fixed a bug where a resumed session showed the summary as
  the user's own prompt ([changelog 2.1.332][cc-changelog]). The redraw must mark the summary as
  not typed by the person.
- **Trim.** Claude Code can delete the history before a compaction from large `-p` transcripts.
  Resume still works ([env vars][cc-env], `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC`).

## CDA-296: The manual compaction Action

- **During a running task.** Codex refuses `/compact` while a task runs
  ([`slash_command.rs`][cx-during]). OpenCode accepts it as a queued item. By default it is a steer
  that runs before the next model call, even mid-work, ahead of queued messages
  ([API doc][oc-api]). The TUI shows "Compaction queued" ([`index.tsx`][oc-tui]). Gemini CLI refuses
  a second `/compress` while one is pending ([`compressCommand.ts`][gm-command]).
- **Arguments.** Codex, Gemini CLI and OpenCode take no focus text
  ([`slash_command.rs`][cx-args], [`compressCommand.ts`][gm-command], [API doc][oc-api]).
  Gemini CLI also answers to `/compact` and `/summarize`.
- **Refusal reasons.** Claude Code answers "Not enough messages to compact." on a short conversation
  ([troubleshooting][cc-trouble]). OpenCode fails with "Nothing to compact yet"
  ([`compaction.ts`][oc-nothing]). A Claude Code `PreCompact` hook can block a manual compaction and
  show its reason ([hooks][cc-hooks]).

## CDA-297: How the TUI shows a compaction

- **Claude Code** shows a row "Compacted (ctrl+o to see full summary)". The summary is collapsed.
  The docs show this only through changelog fixes: a stray copy of that row in Remote Control
  (2.1.314) and a cut-off "Compacting..." spinner in VS Code (2.1.305) ([changelog][cc-changelog]).
- **Codex** shows the status "Compacting context" with "Making room to continue." and a timer, then
  "Context compacted · <duration>". The summary is not shown ([`compaction.rs`][cx-tui]).
- **Gemini CLI** shows "Context compressed from X% to Y%." with "Change threshold in /settings."
  The summary is not shown ([`useGeminiStream.ts`][gm-ui]).
- **OpenCode** draws a divider labelled "Compaction" with a spinner, streams the summary in full as
  Markdown, and adds the request's tokens, such as "12,000 in · 900 out". A failure shows ✗ and the
  error ([`index.tsx`][oc-tui]).

The options are a collapsed summary, a full summary, or a one-line notice. The extra figure can be
the token change, the duration or the cost.

## CDA-298: Headless and benchmark runs

- **All four compact in headless runs.** Compaction sits in each agent's core loop, which headless
  runs share. Claude Code `-p` uses the `auto` window by default ([headless][cc-headless]).
- **Reporting differs.** Claude Code emits `compact_boundary` in its JSON stream
  ([SDK reference][cc-sdk]). Codex `exec` prints "context compacted" to stderr in its human output
  ([`event_processor_with_human_output.rs`][cx-exec]). Gemini CLI emits no headless event for a
  compression ([`event-translator.ts`][gm-events]). OpenCode `run --format json` maps steps, text,
  reasoning and tools only ([`noninteractive.ts`][oc-run]).
- **Overflow in headless.** Gemini CLI turns a predicted overflow into a fatal `RESOURCE_EXHAUSTED`
  error ([`event-translator.ts`][gm-events]). A benchmark run with Gemini CLI's design would end the
  task instead of recovering.

## CDA-560: Tool Result pruning

This section was added on **2026-12-29** for
[CDA-560](https://datn-fit-hcmus.atlassian.net/browse/CDA-560). It answers one question: does an
agent clean old tool output by its own rules, before or instead of a summary? It adds two sources to
the pins above:

- **OpenCode v1**: `anomalyco/opencode` at commit `8c94e90` (2026-07-01), the last commit that
  changed `packages/opencode/src/session/compaction.ts`. Commit `44b6938` (2026-07-21) removed
  `packages/opencode`.
- **Anthropic API**: the [context editing][an-edit] and [prefix checks][an-prefix] pages, read on
  2026-12-29.

Findings:

- **Pi has no prune step.** The only cut is in the summary request, which keeps the first 2,000
  characters of each tool result (`docs/research/pi-compaction.md`).
- **OpenCode v1 prunes successful tool outputs.** `SessionCompaction.prune` walks back from the
  newest message ([`compaction.ts`][oc1-prune]). It skips the newest two user turns, stops at a
  previous summary or at an output that it already pruned, and skips the `skill` tool. It keeps the
  newest 40,000 tokens of tool output (`PRUNE_PROTECT`). It marks the older outputs only when they
  add up to more than 20,000 tokens (`PRUNE_MINIMUM`) ([`compaction.ts`][oc1-const]). It looks only
  at parts with status `completed`, so a failed tool call is never pruned.
- **OpenCode v1 stores the prune and replaces the text when it builds the request.** A pruned part
  gets `state.time.compacted`, saved with the part. When OpenCode turns parts into model messages,
  a marked output becomes `[Old tool result content cleared]`, and its attachments are dropped
  ([`message-v2.ts`][oc1-text]). The tool call stays.
- **OpenCode v1 prunes after every prompt, not at a threshold.** The prompt loop starts `prune` in
  the background each time it ends ([`prompt.ts`][oc1-when]). It runs only when the configuration
  sets `compaction.prune`, and `OPENCODE_DISABLE_PRUNE` turns it off ([`config.ts`][oc1-flag]).
- **OpenCode at `959af89` has no prune step.** `packages/core/src/session/compaction.ts` holds no
  prune function, and its `compaction` configuration has no `prune` key
  ([`compaction.ts` config][oc-cfg]). The v1 migration turns a pruned output into the same
  placeholder text ([`v1-migration.bun.ts`][oc-migrate]).
- **Claude Code docs describe no tool result clearing.** The [prompt caching][cc-cache] page
  describes removing older images and PDFs when a request would pass a size limit. Compaction is a
  summary of the whole conversation ([context window][cc-window]). The docs are silent on pruning
  tool results.
- **The Anthropic API clears tool results on the server.** `clear_tool_uses_20250919` starts above a
  `trigger`, 100,000 input tokens by default, and clears the oldest tool results first. It keeps
  the newest 3 tool uses by default, skips `exclude_tools`, and puts placeholder text in place of
  each result. It keeps the tool call unless `clear_tool_inputs` is true. `clear_at_least` skips a
  clearing that frees too little "to make the cache invalidation worthwhile" ([context
  editing][an-edit]). The client keeps the full history.
- **Changing an earlier message invalidates later thinking.** On models with preserved thinking, a
  request fails the prefix check if an earlier message changed after a thinking block was produced.
  Claude Opus 5.6, Sonnet 5.6 and Fable 5.2 answer with HTTP 400, and the 5.5 models can. Leaving
  out the newest thinking blocks is allowed. Server-side context editing does not count as a
  change ([prefix checks][an-prefix]).
- **Every prune breaks the prompt cache from the changed message on.** The Anthropic context editing
  page says that tool result clearing invalidates cached prefixes. The Claude Code prompt caching
  page says that a change anywhere in the prefix recomputes everything after it.

## Checked and found to match Pi

- Claude Code's `/compact [instructions]` has the same shape as Pi's `/compact [instructions]`.
- Claude Code and OpenCode compact and retry after a provider overflow, as Pi does.
- Claude Code resumes from the last summary, the unsummarized messages and every later message.
  OpenCode keeps the kept range as a pointer (`keepID`). Both match Pi's `firstKeptEntryId`.
- OpenCode and Gemini CLI update the previous summary instead of starting again, as Pi does.
- Every agent has a hook before compaction (Claude Code `PreCompact`, Codex pre-compact hooks,
  Gemini CLI `PreCompress`, OpenCode request hooks). Pi has `session_before_compact`.
- Gemini CLI never cuts between a tool call and its result, as Pi does.
- Claude Code and OpenCode can turn auto-compaction off and keep the manual command, as Pi does.

[pi]: https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/docs/compaction.md
[cx-compact]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/core/src/compact.rs#L124-L480
[cx-keep]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/core/src/compact.rs#L735-L867
[cx-prompt]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/prompts/templates/compact/prompt.md
[cx-prefix]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/prompts/templates/compact/summary_prefix.md
[cx-midturn]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/core/src/session/turn.rs#L740-L863
[cx-overflow]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/core/src/session/turn.rs#L2284-L2292
[cx-limit]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/protocol/src/openai_models.rs#L581-L592
[cx-window]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/core/src/session/context_window.rs#L58-L130
[cx-error]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/protocol/src/error.rs#L157-L160
[cx-item]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/history/src/lib.rs#L614-L636
[cx-during]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/tui/src/slash_command.rs#L264-L272
[cx-args]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/tui/src/slash_command.rs#L174-L202
[cx-tui]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/tui/src/chatwidget/compaction.rs
[cx-exec]: https://github.com/openai/codex/blob/e4bc8b4e9e921aabee4835f9afd51917b4286ed9/codex-rs/exec/src/event_processor_with_human_output.rs#L224-L227
[gm-threshold]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/context/chatCompressionService.ts#L645-L673
[gm-split]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/context/chatCompressionService.ts#L363-L420
[gm-compress]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/context/chatCompressionService.ts#L675-L873
[gm-config]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/docs/reference/configuration.md#L565-L569
[gm-trigger]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/core/client.ts#L732-L759
[gm-swap]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/core/client.ts#L1278-L1335
[gm-resume]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/core/geminiChat.ts#L468-L485
[gm-continue]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/cli/src/ui/hooks/useGeminiStream.ts#L1823
[gm-overflow]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/cli/src/ui/hooks/useGeminiStream.ts#L1556-L1577
[gm-ui]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/cli/src/ui/hooks/useGeminiStream.ts#L1513-L1543
[gm-command]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/cli/src/ui/commands/compressCommand.ts
[gm-events]: https://github.com/google-gemini/gemini-cli/blob/8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6/packages/core/src/agent/event-translator.ts#L185-L193
[oc-ceiling]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/compaction.ts#L1220-L1228
[oc-nothing]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/compaction.ts#L125
[oc-model]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/compaction.ts#L286-L308
[oc-template]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/compaction.ts#L178-L254
[oc-checkpoint]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/compaction.ts#L480-L499
[oc-request]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/compaction.ts#L557-L580
[oc-length-fail]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/compaction.ts#L860-L864
[oc-events]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/compaction.ts#L940-L983
[oc-auto]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/runner/llm.ts#L290-L297
[oc-retry]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/runner/llm.ts#L366-L371
[oc-length]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/runner/llm.ts#L407-L441
[oc-stale]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/runner/llm.ts#L452-L470
[oc-overflow]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/session/runner/step.ts#L240-L251
[oc-api]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/plugin/skill/opencode/api/session/compact.md
[oc-tui]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/tui/src/routes/session/index.tsx#L2391-L2477
[oc-run]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/cli/src/run/noninteractive.ts#L484-L581
[cc-cache]: https://code.claude.com/docs/en/prompt-caching#compacting-the-conversation
[cc-window]: https://code.claude.com/docs/en/context-window#what-survives-compaction
[cc-model]: https://code.claude.com/docs/en/model-config#context-window-and-auto-compaction
[cc-costs]: https://code.claude.com/docs/en/costs#reduce-token-usage
[cc-hooks]: https://code.claude.com/docs/en/hooks#precompact
[cc-sdk]: https://code.claude.com/docs/en/agent-sdk/typescript#sdkcompactboundarymessage
[cc-sessions]: https://code.claude.com/docs/en/sessions
[cc-trouble]: https://code.claude.com/docs/en/troubleshooting#auto-compaction-stops-with-a-thrashing-error
[cc-headless]: https://code.claude.com/docs/en/headless#change-when-a-session-compacts
[cc-env]: https://code.claude.com/docs/en/env-vars
[cc-changelog]: https://code.claude.com/docs/en/changelog
[oc1-const]: https://github.com/anomalyco/opencode/blob/8c94e9005ffe55a51aa664a47bbe58bb58b4ddb0/packages/opencode/src/session/compaction.ts#L28-L32
[oc1-prune]: https://github.com/anomalyco/opencode/blob/8c94e9005ffe55a51aa664a47bbe58bb58b4ddb0/packages/opencode/src/session/compaction.ts#L241-L286
[oc1-text]: https://github.com/anomalyco/opencode/blob/8c94e9005ffe55a51aa664a47bbe58bb58b4ddb0/packages/opencode/src/session/message-v2.ts#L290-L296
[oc1-when]: https://github.com/anomalyco/opencode/blob/8c94e9005ffe55a51aa664a47bbe58bb58b4ddb0/packages/opencode/src/session/prompt.ts#L1337
[oc1-flag]: https://github.com/anomalyco/opencode/blob/8c94e9005ffe55a51aa664a47bbe58bb58b4ddb0/packages/opencode/src/config/config.ts#L581-L583
[oc-cfg]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/schema/src/config/compaction.ts
[oc-migrate]: https://github.com/anomalyco/opencode/blob/959af890d6747e78116ff36bd78b7ccd040549e5/packages/core/src/database/v1-migration.bun.ts#L1074
[an-edit]: https://platform.claude.com/docs/en/build-with-claude/context-editing
[an-prefix]: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
