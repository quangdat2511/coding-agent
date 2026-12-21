# CDA-466: Session export in Pi and other agents

## Snapshot and scope

This note describes how Pi exports a session to HTML and what four other agents offer. It lists
only facts that can change a decision of map CDA-465. It decides nothing.

All sources were read on **2026-12-21** at these pins:

- **Pi**: `earendil-works/pi` `main` at commit `992d4b2` (21/12/2026, after tag `v1.10.0`), package
  `packages/coding-agent`. Paths below are relative to that package. The source was read, not run.
- **Claude Code**: closed source. Third-party guides and public issue reports about `/export`.
- **Codex, Gemini CLI, OpenCode**: their public documentation and issue reports, read through a web
  search. They are secondary sources, so this note uses them only for the broad shape.

## Question

How does Pi turn a session into a file that another person can read, and where would copying Pi
break this repository's rule that the export shows what the Session view shows (ADR 0009 §4.9, ADR
0013)?

## Short answer

- Pi has two exports. `/export` writes HTML by default and JSONL when the path ends in `.jsonl`.
  `pi --export <file> [output]` writes HTML from a session file and exits.
- Pi renders in the browser. The HTML file holds the raw session entries as base64 JSON, a 2,055-line
  viewer script, and three vendored libraries (`marked`, `marked-cjk-friendly`, `highlight.js`). The
  viewer draws its own layout, not the TUI's.
- Pi's page is not the TUI view. It has a tree sidebar for branches, filters, markdown rendering, a
  system prompt and tool list, and its own tool layouts.
- Extension tools render through their TUI renderers, then ANSI to HTML, but only in `/export`. The
  CLI export has no extensions, so their results show as raw content.
- XSS defence is in the viewer script: `escapeHtml` on every value, a scheme allow-list for markdown
  links and images, and replacement callbacks so `$&` in a script is not expanded.
- The output path defaults to `pi-session-<session file basename>.html` in the process working
  directory. Pi overwrites an existing file without asking.

## Pi in detail

### Entry points

- `src/core/slash-commands.ts`: `export` is a built-in command, "Export session (HTML default, or
  specify path: .html/.jsonl)".
- `src/modes/interactive/interactive-mode.ts` `handleExportCommand`: reads an optional path, quoted
  or not. A `.jsonl` path calls `session.exportToJsonl`, any other path calls
  `session.exportToHtml` with the current theme. Success and failure are status lines.
- `src/cli/args.ts`: `--export <file> [output]` exports a session file to HTML and exits.
- `src/core/session-export.ts`: the JSONL export writes the current branch of the session tree with
  a fresh header, re-linking `parentId`. It is a copy of the session, not a view of it.

### HTML generation (`src/core/export-html/index.ts`)

- `generateHtml` reads `template.html`, `template.css`, `template.js` and the vendored scripts at
  runtime from the package's template folder, so a compiled build must ship that folder.
- The session data (`header`, `entries`, `leafId`, optional `systemPrompt`, `tools`, pre-rendered
  tool HTML) is serialized to JSON and base64 encoded into `<script type="application/json">`.
- Theme colors become CSS custom properties. Export background colors derive from the theme's user
  message color when the theme does not set them.
- `exportSessionToHtml` refuses an in-memory session ("Cannot export in-memory session to HTML") and
  a session with no file yet ("Nothing to export yet - start a conversation first").
- `exportFromFile` opens any session file and exports it without the system prompt, the tool list or
  the extension renderers.

### The viewer (`template.js`)

- It draws a header, a filterable tree of all entries (Default, No-tools, User, Labeled, All), and
  the messages of the selected branch.
- Assistant text goes through `marked` with link and image URLs checked against an allow-list
  (`http`, `https`, `mailto`, `tel`, `ftp`) after stripping C0 control characters. Code goes through
  `highlight.js`.
- Built-in tools (`bash`, `read`, `write`, `edit`, `ls`) have hand-written layouts. A compaction
  entry shows as `[compaction: <n>k tokens]` in the tree and as its summary in the message list.
- Tests cover XSS, embedded `</script>` text, CJK text, whitespace, cost, deep trees and ANSI links
  (`test/export-html-*.test.ts`).

### Extension tools (`tool-renderer.ts`, `ansi-to-html.ts`)

- During `/export`, each custom tool call and result is rendered with its TUI renderer at a width of
  100 columns, collapsed and expanded, and the ANSI output is converted to HTML spans.

## Other agents

- **Claude Code**: `/export` saves the conversation shown on screen as plain text, to a file or the
  clipboard. `/export <file>` skips the choice. Public reports describe empty files on long
  conversations and silent overwrite of an existing file.
- **Gemini CLI**: `/chat share <file>` writes the conversation as Markdown or JSON. This comes from
  memory of its command docs and was not re-checked at a pin.
- **OpenCode**: `/share` uploads the session and returns a public link. A community skill uses
  `opencode export <id>` to get JSON and converts it to Markdown with its own script.
- **Codex**: not checked for this note. Its sessions are rollout JSONL files.

Among the agents checked, only Pi writes a self-contained HTML page, and OpenCode uploads sessions
to a service.

## What this means for map CDA-465

- **Fidelity.** Pi's viewer renders entries itself, so it would not show this repository's Session
  view rows, such as `compaction [completed, automatic] 182k → 21k tokens · $0.0123` or
  `run [failed, MODEL_FAILURE]`. The Session view already has one layout function,
  `sessionViewRows` in `packages/tui/src/rows.ts`, and one source, the redraw of the Session file
  through `projectSessionLogEntry` (ADR 0009 §4.9). Rendering those rows on our side keeps the page
  and the view the same by construction.
- **No JavaScript needed.** The Session view shows plain text with tones, no markdown. A static page
  needs no viewer script and no vendored libraries, which removes Pi's XSS surface of markdown links
  and the packaging of a template folder in compiled builds.
- **Compaction notes.** The Session view hides notes until Ctrl+O. HTML `<details>` gives the same
  collapsed and expanded states without a script.
- **Extension Tools.** Pi gets custom tool output only from a live session. Here the projection
  already stores an Extension Tool's `renderResult` lines as `extension_lines` details when the
  Extension is loaded. A CLI export without Extensions falls back to the content text, as Pi does.
- **System prompt and tool list.** Pi adds them, but the Session view does not show them, so they
  are not part of "what the Session view shows".
- **Overwrite.** Pi and Claude Code overwrite silently, and Claude Code has a public complaint about
  it.
- **Upload.** Pi `/share`, OpenCode `/share` and Claude Code's share features send session content
  to a service. That is outside this map.

## Sources

- Pi: `packages/coding-agent/src/core/session-export.ts`, `src/core/export-html/index.ts`,
  `template.html`, `template.js`, `tool-renderer.ts`, `src/core/slash-commands.ts`,
  `src/modes/interactive/interactive-mode.ts` (`handleExportCommand`), `src/cli/args.ts`,
  `docs/sessions.md`, `docs/slash-commands.md`, `test/export-html-xss.test.ts`, at `992d4b2`.
- Claude Code `/export`: [blog.vincentqiao.com](https://blog.vincentqiao.com/en/posts/claude-code-export/),
  [silent overwrite report](https://claudeissues.com/issue/56759-bug-export-silently-overwrites-existing-files-without-confirmation).
- OpenCode `/share`: [mintlify mirror of the docs](https://www.mintlify.com/anomalyco/opencode/cli/commands/share).
