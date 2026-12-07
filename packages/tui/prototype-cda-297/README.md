# PROTOTYPE: how the Full-screen TUI shows a compaction (CDA-297)

Throwaway code. It is not tested and it never merges into `main`. It answers CDA-297: how the
Session view draws a compaction, how the frame shows a compaction that runs, whether a key starts
one, and whether the Session Usage row shows context use against the Context Window.

The prototype changes the real TUI of this branch (`packages/tui/src`, each change marked
`PROTOTYPE (CDA-297)`) and drives it with a fake Session Controller. The decisions of CDA-290 to
CDA-296 give the data: the `compaction` entry, `TuiModel.compaction` and the refusal codes.

## Run it

You run these commands from the repository root of this branch.

```bash
bun packages/tui/prototype-cda-297/main.tsx
bun packages/tui/prototype-cda-297/main.tsx --variant=B --scene=manual-running
bun packages/tui/prototype-cda-297/snapshot.ts
```

The last command writes every variant in every scene to `snapshots.txt`.

On Windows, `bun` runs the driver directly. The `coding-agent` bin limit does not apply here.

In the driver, Alt+V switches the variant and Alt+S the scene. The top border names both. Type
`/compact` or `/compact keep the retry decisions` with no run to start a Manual Compaction, which
ends after 5 seconds. Esc cancels it. `::help` lists the other commands, and Esc Esc quits.

## Scenes

- `auto-running`: an Automatic Compaction at the threshold, before Model Turn 5. It completes after
  4 seconds.
- `auto-completed`: that compaction completed, and Model Turn 5 streaming.
- `overflow`: Model Turn 7 got a Context Overflow, Overflow Recovery compacted, and the turn runs
  again.
- `failed`: a failed threshold compaction, then a failed Overflow Recovery that ends the run.
- `manual-running`: a Manual Compaction with no Agent Run.
- `manual-done`: that Manual Compaction completed, after an earlier one the person cancelled.
- `no-window`: as `manual-done`, with no known Context Window.

## Variants

- **A, One line.** The row is `compaction [completed, automatic] 171k → 22k tokens`, in the style
  of the `verification` and `run` rows, and never expands. A failed row adds the failure message,
  and a failed threshold row adds that Automatic Compaction is off for the rest of the Coding Task.
  A running Manual Compaction shows only as `⠋ compacting` in the top border, with the hint
  `Esc cancel compaction`. No key starts a compaction. The Session Usage row does not change.
- **B, Expandable block.** A's header plus the cost of the summary request, and a line under it:
  `▸ 9 lines of notes, 4 files read, 3 modified · Ctrl+O shows them`. Ctrl+O shows the notes and
  the file lists of every compaction row, and hides them again. A running Manual Compaction also
  gets a temporary row with a timer at the end of the Session view. The Session Usage row ends with
  `context 171k of 200k (86%)`, narrowed to `context 86%`, with `~` while the figure is an
  estimate.
- **C, Divider and status row.** The row is a rule across the Session view with a label, such as
  `── compacted automatically · 171k → 22k tokens ──`. A running compaction, Manual or Automatic,
  gets a status row with a timer above the Prompt, and the top border says `compacting` for both.
  Ctrl+K starts a Manual Compaction with no focus. A gauge in the top border shows context use:
  `▰▰▰▰▱▱▱▱ 48%`.

## What the prototype adds to the data

- `SessionViewEntry` gains `kind: "compaction"` with `reason`, `status`, `failure` and the
  `details` fields of CDA-293 §3. B also reads `costUsd`, the Turn Cost of the summary request.
- `TuiModel.compaction` is `{ id, startedAt? }`. Only the timers of B and C need `startedAt`.
- `TuiSession.context` is `{ tokens, window?, estimated }`. Only B and C read it.
- `onPrototypeCompactionCancel` on `TuiProps` stands in for the `compaction.cancel` Action, because
  the type test in `coding-agent` refuses a TUI Action that the controller does not have.
- `/compact` reaches the driver as `session.submit`, because the driver plays Group 2's router. Its
  refusals therefore come back on that reply.
