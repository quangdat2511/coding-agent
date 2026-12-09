# PROTOTYPE: slash-command autocomplete and command feedback in the Full-screen TUI (CDA-326)

Throwaway code. It is not tested and it never merges into `main`. It answers CDA-326: how
slash-command autocomplete, argument completion and the feedback of a slash command look and behave
in the `Full-screen TUI`, next to the `Prompt`, the `Queue strip`, the `Extension Widgets` and the
`Session view`, and how they degrade on narrow and short terminals.

The prototype changes the real TUI of this branch (`packages/tui/src`, each change marked
`PROTOTYPE (CDA-326)`: a popup slot in `frameLayout`/`Frame`, and the autocomplete keys ahead of
the key table in `mountTui`) and drives it with a fake Session Controller that plays CDA-323's
dispatch in `session.submit`: Built-in > Extension > Prompt Template, unknown `/...` falls through
as a Coding Task, a refusal restores the text to the Prompt. The catalog holds the six built-ins,
three Extension Commands and five Prompt Templates from `cli`, `user` and `repo` (CDA-325); a repo
template named `/review` is shadowed by the Extension Command and hidden.

## Run it

From the repository root of this branch:

```bash
bun packages/tui/prototype-cda-326/main.tsx
bun packages/tui/prototype-cda-326/main.tsx --variant=B --feedback=3 --scene=running
bun packages/tui/prototype-cda-326/snapshot.ts
```

The last command writes every variant and feedback style to `snapshots.txt`.

In the driver: Alt+V next variant, Alt+F next feedback style, Alt+S next scene (`idle`, `running`,
`busy-frame`), Alt+E toggles what Enter does on a command that takes arguments. The top border
names all four. Type `/` to start. Esc Esc quits.

## Variants (where autocomplete shows)

- **A, list above the Prompt.** Up to 5 rows between the Queue strip (or the Session view) and the
  Prompt, with a `1/13 ↑↓ more` row when more match. The rows come from the Session view first.
- **B, list below the Prompt (Pi).** The same list between the Prompt and the Session Usage row,
  behind its own separator. The Prompt moves up while the list is open.
- **C, ghost text and border.** No list. The rest of the selected name shows dimmed after the
  cursor, and the bottom border shows `/name · description · source · 1/13 ↑↓ · Tab`.

Each row: `/name <arg hint>`, the description, and the source on the right (nothing for
built-ins, `ext:<id>`, `repo`, `user`, `cli`). A narrow terminal drops the description first, then
the source. After `/name ` the list shows the Extension's argument completions, or one hint row
`/compact [focus]  Summarize...` when the command has a hint and no completions.

Keys while open: Up/Down choose (wrap), Tab inserts, Enter inserts and submits (Alt+E: only when
the command takes no argument), Esc closes the list for this text (it does not cancel the run).

## Feedback styles (where a command's result or refusal shows)

1. **Border notice.** The result or refusal in amber in place of the key hints, until the next key;
   `/help` as notice rows in the Session view (CDA-323's ephemeral Session notice).
2. **Session view rows.** An echo row `› /reload` and the result row, refusals included.
3. **Toast above the Prompt.** One row `/reload → Reloaded ...` in the popup slot until the next
   key; `/help` as the whole list there, closed by Esc.
