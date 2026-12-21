# Session export page prototype (CDA-469)

Throwaway. Not a workspace package, not shipped, no tests. It answers one question for map
CDA-465 and is never merged to `main`.

Question: does an HTML page built from the Session view's own rows (`sessionViewRows` in
`packages/tui/src/rows.ts`) show what the Session view shows, compaction rows included, and which
layout reads best?

Run:

```
bun packages/tui/prototype-cda-469/export-page.ts packages/tui/prototype-cda-469/out
```

It writes two pages from a hand-built Session view with every entry kind: user, assistant (with
HTML in its text), read, an edit diff, a failed bash call with a long line, an Extension Tool's
styled lines, a completed automatic compaction with notes, a failed automatic compaction, a
verification, a succeeded and a failed run, a Manual Compaction, a notice and an Extension Message.

- `out/variant-a.html`: the whole view as one `<pre>`, laid out at 100 columns, notes expanded.
- `out/variant-b.html`: one block per entry, rows laid out unwrapped and wrapped by the browser,
  compaction notes in `<details>` with the collapsed line as the summary.

Findings:

- Variant B is kept. Entries read as separate blocks, the page reflows on a phone (375 px), and
  `<details>` gives the Ctrl+O collapsed and expanded states with no script. Variant A wraps at a
  fixed width, so it overflows on a phone and wastes space on a wide screen.
- Text written by the model stays text: `<script>` in an Assistant Message shows as characters.
  The page has a Content-Security-Policy of `default-src 'none'; style-src 'unsafe-inline'`.
- The collapsed line drops " · Ctrl+O shows them", because the page has no keys.
- An unwrapped indented row that the browser wraps returns to column 0. The build must turn each
  row's leading spaces into a hanging indent so wrapped text stays under its first character.
- Light and dark colors come from `prefers-color-scheme`. Tones map to six CSS classes, one per
  `Tone`.
