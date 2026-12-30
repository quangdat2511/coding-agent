# The recording of `coding-agent run`

`tests/run-recording.test.ts` runs the real `coding-agent run` process once for each of the three
adapters and compares what it sent and logged with the files here
([ADR 0025](../../../../../docs/adr/0025-rpc-mode.md) §10). It protects the TerminalBench results of
[ADR 0005](../../../../../docs/adr/0005-terminalbench-evaluation-protocol.md): `coding-agent run`
must not change by accident.

| Directory | Provider and model |
| --- | --- |
| `anthropic/` | `anthropic/claude-haiku-4-5` |
| `google/` | `google/gemini-3.5-flash-lite`, with `--thinking low` |
| `chat-completions/` | `opencode/deepseek-v4.1-flash`, the model of the evaluation |

Each run works on a copy of [`../named-task/repo/`](../named-task/README.md). Each directory holds:

- `turn-<n>.txt`: the provider's answers. They are **hand-written** in the provider's stream format,
  not a live run. The model calls `read` and a `bash` command that fails, then `edit` and a `bash`
  command that succeeds, and then answers.
- `requests.txt`: every request body, in order.
- `events.txt`: every line of `events.jsonl`, in order.

Both recordings are indented JSON with a line break added after each `\n` in a string, so that a
changed sentence of the system prompt shows as one changed line in each request. They are not valid
JSON, so they do not end in `.json`.

## What is made stable

- Ids, times and durations: `tests/support/fixed-clock-and-ids.ts` replaces the clock and the ids.
- Paths: the folder of the repository copy is `<repo>`, with `/` after it on Windows too.
- The platform that the system prompt names is `<platform>`, because one recording serves Linux,
  macOS and Windows. A name other than the host's own still fails the test.

Everything else is compared as it is, the order of the fields included.

## When the test fails

If the change was not meant to reach `coding-agent run`, fix the change. If it was, record again from
the repository root and commit the difference, so that it appears in review:

```sh
CODING_AGENT_TEST_UPDATE_RUN_RECORDING=1 bun test packages/coding-agent/tests/run-recording.test.ts
```
