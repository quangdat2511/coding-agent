# The compaction task

A Coding Task that passes a 32,000-token Context Window, for the end-to-end tests of compaction.

- `task.md` is the task file for the summary-compaction run.
- `prune-task.md` is the task file for the Tool Result Pruning run (ADR 0013 §18). Its first Model
  Turn reads all of `docs/design.md` (over 4,000 characters), followed by two more Model Turns with
  `read` Tool Calls (`docs/test-plan.md` lines 1-10, then all of `docs/test-plan.md`), so the
  `threshold` compaction before the fourth Model Turn prunes the first Tool Result instead of
  sending a summary request.
- `repo/` is the fixture repository. Each of its two documents reads as about 8,500 estimated tokens,
  so the Compaction Threshold (16,000) is passed after the second `read`, and each one alone is above
  the Kept Messages budget (8,000). A change to either one makes the recordings stale.

A test copies `repo/` into a temporary directory and sets `compaction.contextWindow` to 32,000 in the
Settings File of its `CODING_AGENT_HOME` (`tests/support/compaction-task.ts`).

## Recorded responses

`../google/compaction-task/` and `../google/compaction-manual/` are live recordings, made with
`record-provider.ts` on 2026-12-14 with `gemini-3.5-flash-lite`.

`../google/compaction-task/` holds one headless run of `task.md`: a `read` of `docs/design.md`, a
`read` of `docs/test-plan.md`, the summary request of the Automatic Compaction, and the text answer.

`../google/compaction-manual/` holds one Session: the Coding Task "Read docs/test-plan.md once and
say in two sentences what it covers." (a `read`, then the answer), then the summary request of
`session.compact` with the focus "keep the test plan".

`../google/compaction-prune/` holds one headless run of `prune-task.md`: a `read` of
`docs/design.md`, a 10-line `read` of `docs/test-plan.md`, a full `read` of `docs/test-plan.md`,
and the text answer after Tool Result Pruning replaces the first Tool Result. Its four `turn-*.txt`
files are **hand-written** in Google's SSE stream format (not a live run), matching the wire format
of `../google/compaction-task/`.

`../google/context-overflow-400.synthetic.json` is not a recording. It is a Google `400` that was
recorded for a refused tool declaration, with its message replaced by the Context Overflow text that
`packages/ai/tests/overflow.test.ts` gives, and its `details` removed. A real overflow costs a full
Context Window to record.

`tests/compaction-end-to-end.test.ts` and
`evaluation/terminalbench/tests/test_compaction_end_to_end.py` replay them.

## Recording the responses again

Recording takes live runs with your own Google key. On Linux or macOS, from the repository root:

```sh
export GOOGLE_API_KEY=...
repo_root="$PWD"
fixtures="$repo_root/packages/coding-agent/tests/fixtures"
support="$repo_root/packages/coding-agent/tests/support"
work=$(mktemp -d)
cp -R "$fixtures/compaction-task/repo" "$work/repo"
mkdir "$work/home"
echo '{"compaction":{"contextWindow":32000}}' > "$work/home/settings.json"
export CODING_AGENT_HOME="$work/home" CODING_AGENT_OFFLINE=1
```

The headless summary-compaction run:

```sh
rm -rf "$fixtures/google/compaction-task"
CODING_AGENT_TEST_RECORD_DIR="$fixtures/google/compaction-task" \
  bun --no-env-file --config=/dev/null --preload "$support/record-provider.ts" \
  packages/coding-agent/src/cli.ts run --task-file "$fixtures/compaction-task/task.md" \
  --provider google --model gemini-3.5-flash-lite --approval-policy auto-approve \
  --output-dir "$work/out" --repo-root "$work/repo"
```

The headless Tool Result Pruning run (keep the recording only if `$work/out-prune/events.jsonl`
holds a `compaction_completed` with outcome `pruned`):

```sh
rm -rf "$fixtures/google/compaction-prune"
CODING_AGENT_TEST_RECORD_DIR="$fixtures/google/compaction-prune" \
  bun --no-env-file --config=/dev/null --preload "$support/record-provider.ts" \
  packages/coding-agent/src/cli.ts run --task-file "$fixtures/compaction-task/prune-task.md" \
  --provider google --model gemini-3.5-flash-lite --approval-policy auto-approve \
  --output-dir "$work/out-prune" --repo-root "$work/repo"
```

The Session, which `/compact` cannot drive yet:

```sh
rm -rf "$fixtures/google/compaction-manual"
cd "$work/repo"
CODING_AGENT_TEST_RECORD_DIR="$fixtures/google/compaction-manual" \
  bun --no-env-file --config=/dev/null --preload "$support/record-provider.ts" \
  "$support/fake-tui-process.ts" --provider google --model gemini-3.5-flash-lite
```

Type these lines into it one at a time, each after the Agent Run or compaction before it has ended:

```json
{"id":1,"act":"session.submit","args":{"text":"Read docs/test-plan.md once and say in two sentences what it covers.","kind":"steer"}}
{"id":2,"act":"session.compact","args":{"focus":"keep the test plan"}}
{"id":3,"act":"app.quit","args":{"discard":0}}
```

Keep a recording only if its compaction completed.
