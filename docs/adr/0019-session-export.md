# Session export

Status: accepted

Date: 2026-12-21

## Context

A person wants to keep or show a finished Session outside the terminal: attach it to a bug report,
send it to a reviewer, or read it on a phone. Item 13 of the Pi feature gap asks for an HTML export.
The page must show what the Session view shows, compaction rows included (ADR 0009 §4.9,
[ADR 0013](./0013-context-compaction.md)).

This records the decisions of the map
[Wayfinder: Stage 5 Group 1, Session export and Project trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-465):

- [Research Pi's session export and HTML export, and export in other agents](https://datn-fit-hcmus.atlassian.net/browse/CDA-466)
  read Pi at `earendil-works/pi` `main` `992d4b2` and wrote
  [`docs/research/session-export.md`](../research/session-export.md).
- [Decide how Session export renders, where it lives, and its /export and CLI surface](https://datn-fit-hcmus.atlassian.net/browse/CDA-468)
  settled §§1–6.
- [Prototype the Session export HTML page](https://datn-fit-hcmus.atlassian.net/browse/CDA-469)
  settled §3.2 on branch `prototype/cda-469-session-export-html`.

Pi builds its page in the browser. It embeds the raw Session entries as JSON and ships a script with
vendored `marked` and `highlight.js`. Coding Agent already has one place that turns a Session file
into rows: the redraw that resume uses. This record reuses it.

## Decision

### 1. Source: the redraw of the Session file

**Amendment (CDA-636, CDA-646).** Session Export redraws Advisor Reviews, their
verdicts, points, tokens and costs, and the reasons for skips or failures (ADR 0031).

- The export reads the Session file and folds every stored line through `projectSessionLogEntry`,
  as resume redraws the Session view (ADR 0009 §4.9). It does not read the live `TuiModel`.
- Automatic, overflow and Manual Compaction rows, failed ones included, come from the same
  projection, so they are on the page by construction.
- Session notices are not on the page, because they are not stored (ADR 0009 §4.9). The temporary
  row of a running Manual Compaction is not on it either.
- An Assistant Message that is still streaming shows `assistant [streaming]` with the text stored
  so far.

### 2. Renderer: the Session view's own rows

- `@coding-agent/tui` gets a pure function in a new module that imports neither Ink nor React. It is
  published as the subpath `@coding-agent/tui/session-html`, beside `@coding-agent/tui/format`:

  ```typescript
  export interface SessionHtmlPage {
    readonly title: string; // the Session name, or "Untitled Session"
    readonly facts: readonly { readonly label: string; readonly value: string }[];
    readonly sessionView: readonly SessionViewEntry[];
    readonly footer: string; // Coding Agent version and commit
    readonly note?: string; // one line, for example "Extension results show as plain text."
  }
  export function renderSessionViewHtml(page: SessionHtmlPage): string;
  ```

- The function lays out each entry with the code that the Session view uses (`sessionViewRows` and
  the entry layouts in `rows.ts`), then turns the rows into HTML. The labels exist once, so the page
  cannot drift from the view. The exhaustive switch on `SessionViewEntry.kind` makes a new entry kind
  fail to compile until the page handles it.
- Coding Agent words the header facts. tui does no I/O and reads no clock.
- The Biome rule that keeps the headless path off the main tui entry also allows
  `@coding-agent/tui/session-html`. `check:runtime-imports` bundles the new subpath and fails when it
  imports `ink` or `react`.

### 3. Page content and layout

#### 3.1 Content

- Header facts, in this order: Session (name and id), Repository (the Repository Root's basename,
  never the absolute path), Model (the Session's model at the end of the file), Created and Exported
  (UTC), Usage (tokens with `formatTokens`, cost with `formatCost`, no cost when it is unknown).
- Body: one block for each Session view entry, in order.
- A completed compaction with notes is a `<details>` element. Its summary is the collapsed line
  without " · Ctrl+O shows them". Its body is the notes and the lists of files read and modified, as
  Ctrl+O expands them. The text comes from one helper that the Session view also uses.
- Extension Tool results: for `/export`, Coding Agent passes the live `renderersOf` to the fold, so
  a loaded Extension's `renderCall` and `renderResult` lines show as in the view. The CLI loads no Extensions, so those results show
  their content text, as the Session view does when the Extension is not loaded. The page `note`
  says so for a CLI export.
- Not on the page: the system prompt, the tool list and Extension Entries. The Session view does not
  show them.

#### 3.2 Layout (from the prototype)

- Each entry is one bordered `<section>` with a class for its kind. A Coding Task has a left accent
  bar.
- Rows are laid out unwrapped and the browser wraps them (`white-space: pre-wrap`,
  `overflow-wrap: anywhere`). A row's leading spaces become a hanging indent, so a wrapped row stays
  under its first character.
- Monospace text, a page width of about 110 characters.
- The six `Tone` values map to six CSS classes. Light and dark colors come from
  `prefers-color-scheme`.
- The header is a definition list. The footer names the Coding Agent version and commit.

### 4. Entry points

#### 4.1 `/export [path]`

- A new Built-in Slash Command: `"Export the Session as an HTML page"`, `argumentHint: "[path]"`.
  `session.submit` dispatches it after the `input` hook, like the other built-ins.
- It calls a new JSON-only Session Controller Action `session.export { path?: string }`. The reply
  is `{ ok: true, path }` with the absolute path written. The TUI shows a meta Session notice
  "Session exported to <path>".
- Refusals: `nothing_to_export` (no Session file yet, ADR 0009 §4.5), `not_saved` (the Session is
  not being saved, because a write to its file failed or its lock could not be taken, so a page would
  miss Coding Tasks without saying so), `invalid_path` (the path does not end in `.html` or `.htm`,
  or it names a folder), `write_failed` (value-free, names the errno code), `stopping`.
- It is allowed during an Agent Run and during a Manual Compaction, because it changes nothing in
  the Session. **Amendment (CDA-385).** The Action, and so `/export`, refuses with `task_starting`
  while a Coding Task is accepted and its Agent Run has not started, as when a Virtual Model picks a
  model. The page is read as Resume reads the Session file, so it would show that Coding Task as one
  that Coding Agent stopped first. The check uses the Session file as the export read it, because a
  Coding Task can be accepted after the Action was called. It writes nothing.

#### 4.2 `coding-agent export`

```text
coding-agent export <session-id> [--output <file>] [--repo-root <dir>] [--worktree <name>]
```

- It finds the Session in the Repository Root's Session folder, as `coding-agent sessions` lists it.
  It takes no Session lock.
- A damaged or newer Session file is refused with the reason that resume gives.
- Exit codes: 0 written, 1 write failed, 2 usage error or Session not found or refused.
- It reads no Settings File, no Extensions, no Credentials File and no network.

### 5. Output

- Default path: `coding-agent-session-<sessionId>.html` in the process's working directory. An
  explicit path is relative to that folder or absolute.
- A re-export to the same path replaces the file.
- The page is written as UTF-8 to a sibling temporary file and renamed into place, with mode
  `0o600` like the Session file (ADR 0009 §4.4). A missing parent folder is created.

### 6. Safety

- Every text is HTML-escaped (`&`, `<`, `>`, `"`, `'`). Model and tool text stays text: no markdown,
  no links.
- The page has no `<script>` and no external resource. Its Content-Security-Policy meta is
  `default-src 'none'; style-src 'unsafe-inline'`.
- The Session file is already redacted when written (ADR 0009 §4.4). The fold also runs the
  Session's current redactor, as the live projection does.

### 7. Amendments to earlier ADRs

- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §5, §9**: the tui subpath
  `@coding-agent/tui/session-html` with `renderSessionViewHtml` and `SessionHtmlPage`, and its bundle
  check.
- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §7.3, §9.6**: the Action
  `session.export` and the CLI command `coding-agent export`.
- **[ADR 0014](./0014-slash-commands.md) §1.2, §2.2**: the Built-in Slash Command `/export`.

Confirmed zero changes to:

- [ADR 0005](./0005-terminalbench-evaluation-protocol.md): headless `coding-agent run` writes no
  Session file (ADR 0009 §11), so it has no export. Its `events.jsonl` stays as it is.
- [ADR 0013](./0013-context-compaction.md): the compaction rows are reused, not changed.
- Packages `@coding-agent/ai`, `@coding-agent/agent-core` and `@coding-agent/tools`.

### 8. Amendments

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0029](./0029-live-reasoning.md)) amended this record:

- **Reasoning on the page** (§3.1, §3.2): the page shows the readable reasoning that the Session
  file holds, expanded at first. One button collapses or expands all of it, and a collapsed message
  keeps a "▸ thinking" line. The button is CSS only, so §6 does not change. See ADR 0029 §6.

## Considered options

- **Pi's browser viewer** (embedded JSON, a script, vendored `marked` and `highlight.js`): a
  different layout from the Session view, a larger XSS surface, and a template folder to ship in
  compiled builds. Rejected.
- **A second renderer in Coding Agent over `SessionViewEntry`**: every label written twice.
  Rejected.
- **The live `TuiModel` as the source**: it holds startup notices that can name local paths, and
  the CLI has no `TuiModel`. Rejected.
- **One `<pre>` laid out at a fixed width** (prototype variant A): overflows on a phone, leaves wide
  screens half empty, and cannot collapse notes. Rejected.
- **JSONL export like Pi**: the Session file already is JSONL. Rejected.
- **Refuse to overwrite**: adds a flag and a second step to the usual re-export. Rejected.
- **Upload (Pi's `/share`)**: sends Session content to a network service. Out of scope.

## Consequences

- A change to a Session view row also changes the exported page. Group 3 (Huy, Danh) changes rows
  in `packages/tui`. They need no new step, but a new entry kind does not compile until the page
  handles it.
- `@coding-agent/tui` gains one subpath and two exports on it. Its main entry is unchanged.
- `packages/coding-agent/CONTEXT.md` gains **Session Export**.
- Build tickets are in the epic "Build Stage 5: Session export and Project trust".
