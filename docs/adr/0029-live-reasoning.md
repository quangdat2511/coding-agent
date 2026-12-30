# Live reasoning in every Client

Status: accepted

Date: 2026-12-30

## Context

A model that reasons can be silent for a long time. Editors show its reasoning while it streams, and
the prototype of the ACP agent ([ADR 0028](./0028-acp-agent.md)) showed that a thread without it
looks stuck.

No Client shows any today. Agent Core emits only text as live pieces
([ADR 0002](./0002-agent-session-state-machine-and-event-protocol.md) §3), and Reasoning Blocks
occur only inside the finished message ([ADR 0004](./0004-package-apis-and-dependency-direction.md)
§2). Claude and Gemini also send no reasoning text unless the request asks for it, and Coding Agent
does not ask.

This records [Decide how reasoning streams to every
Client](https://datn-fit-hcmus.atlassian.net/browse/CDA-563), of the map [Wayfinder: Stage 6 Group
1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543). It has its own
record because it changes the TUI, the Session export and the model adapters too, not only the new
Clients. Pi was read at `295ba95`.

## Decision

Every Session except `coding-agent run` shows a model's readable reasoning live, in every Client but
one-shot mode.

### 1. What may be shown

Any readable reasoning text, raw or a summary, without saying which it is. Encrypted, redacted and
empty blocks show nothing, and there is no line that says that reasoning is hidden.

### 2. Asking for it

- There is one switch in `StreamOptions`, and no user setting. It does three things: it asks Claude
  and Gemini for the text, it sends the live pieces, and it reads the `reasoning` field of §7.
- It is on for the Agent Runs of every Session. It is off for `coding-agent run`, Compaction
  summaries, Session names and model calls by Extensions. With the switch off, requests and events
  are the same as today.
- Only models that the catalog marks are asked, because Google does not say what a model without
  thinking does with the request.
- For Claude it asks for summarized thinking. That changes neither the answer, the price nor the
  signature, but the answer starts later.

### 3. The live piece

- `ModelStreamEvent` gains `reasoning_delta`, with the start and the stop of a reasoning block.
  Agent Core turns it into `assistant_content_delta` with `kind: "reasoning"`.
- When an answer is stopped or fails, its reasoning stays separate from the answer text.
- Extensions receive the live pieces, as they do for text.
- Redaction works as for text: live pieces one at a time, the saved copy as a whole. A secret that
  is split across two live pieces can reach a Client, as with text today.

### 4. The Clients

| Client | What it gets |
| --- | --- |
| TUI | live, expanded at first; `Alt+T` collapses it ([ADR 0017](./0017-keybindings-and-status.md)) |
| RPC mode and the SDK | live, and whole in the finished message |
| ACP agent | live, as `agent_thought_chunk` |
| `-p --json` | only inside the finished message, so a stopped answer loses it |
| `-p` | never, not even on standard error |

### 5. Saving

- It is saved as the `reasoning` record of
  [ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §4.9, so that reopened threads,
  resume and exports show it.
- The text is stored twice, because the finished message holds it too. The record is the only copy
  when an answer is stopped halfway. Sessions that were saved without the text still show none.
- Several reasoning blocks in one message are joined with a blank line, and come before the answer
  in the TUI, after a resume and in a reopened thread. Live in an editor they keep their real order.
- Gemini's reasoning is never sent back to it, so it does not count towards the context size.

### 6. Session export

- The page shows reasoning, expanded at first, with one button that collapses or expands all of it.
- The button is CSS only, because the page has no script ([ADR 0019](./0019-session-export.md) §6).
  It works by click, without Pi's `T` key.
- Collapsed, each message keeps a "▸ thinking" line, as in the TUI.

### 7. The `reasoning` field of Custom Providers

Servers such as Ollama and vLLM send reasoning in a field named `reasoning`. For Custom Providers
that use Chat Completions we read it as Pi does:

- Only one non-empty field is read in each chunk: `reasoning_content` first, then `reasoning`. A
  server that sends the same text in both does not show it twice.
- The Reasoning Block remembers the name of the field in an optional property of its own, and the
  text goes back under that name. `signature` cannot hold it, because for Chat Completions it
  already holds the JSON of `reasoning_details`.
- Old blocks without a name still go back as `reasoning_content`.
- `reasoning_details` still wins when it is present, so OpenRouter stays as it is.
- OpenCode Go stays as it is, and a field named `reasoning_text` is not read. Pi does both
  differently.

### 8. Left out

Reasoning that OpenAI and xAI send directly is still dropped by our adapter.

### 9. Amendments to earlier ADRs

- **ADR 0002 §3, §6**: reasoning now streams and may be shown.
- **ADR 0004 §2, §10**: the live piece, and the name of the field in the replay rules.
- **[ADR 0005](./0005-terminalbench-evaluation-protocol.md) §6**: stays true for `coding-agent run`.
- **ADR 0009 §4.9**: the `reasoning` record is written.
- **[ADR 0011](./0011-extensions-api.md) §4.1**: `run_event` observers receive the live pieces.
- **ADR 0019 §3**: reasoning on the page, and its button.

## Considered options

- **Asking for reasoning in `coding-agent run` too.** Its requests and events would change, and with
  them what the benchmark measures. Rejected.
- **Keeping it only in the finished message.** A stopped answer would lose it, and a reopened thread
  would show less than the live one. Rejected, except for `-p --json`, which has no live pieces.
- **A script on the export page for the `T` key.** ADR 0019 §6 forbids scripts there. Rejected.

## Consequences

- The person sees that the model is working, and on what.
- Session files grow, because reasoning is stored twice.
- With Claude the answer starts later than today, because the summary comes first.
- `packages/ai` changes: the switch, `reasoning_delta`, the mark in the catalog, and the three
  adapters. Group 1 builds and reviews this. `packages/ai/README.md`, which says that Reasoning
  Blocks appear only in the finished message, changes with the code.
- Until it is built, no Client shows reasoning, as today, and nothing else depends on it.
- Build tickets are in the epic "Build Stage 6: RPC mode, SDK and ACP".
