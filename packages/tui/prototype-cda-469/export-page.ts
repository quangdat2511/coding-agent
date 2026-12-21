// Throwaway prototype for CDA-469 (map CDA-465). Not shipped, not tested, deleted from main.
//
// Question: does an HTML page built from the Session view's own rows (sessionViewRows) show what
// the Session view shows, compaction rows included, and which layout reads best?
//
// Run: bun packages/tui/prototype-cda-469/export-page.ts <out-dir>
// Writes variant-a.html (rows laid out at 100 columns in one <pre>) and variant-b.html (one block
// per entry, rows laid out unwrapped and wrapped by the browser, compaction notes in <details>).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tone } from "../src/colors.ts";
import { formatCost, formatTokens } from "../src/format.ts";
import { sessionViewRows } from "../src/rows.ts";
import type { SessionViewEntry } from "../src/types.ts";

const view: SessionViewEntry[] = [
  { kind: "user", id: "u1", text: "Fix the failing date test in src/dates.ts and run the tests." },
  {
    kind: "assistant",
    id: "a1",
    status: "completed",
    text: "I will read the test first. <script>alert('x')</script> & \"quotes\" stay text.",
  },
  {
    kind: "tool_call",
    id: "t1",
    toolName: "read",
    summary: "src/dates.ts",
    status: "succeeded",
    result: {
      content: "export function parse(s: string) {\n\treturn new Date(s);\n}",
      isError: false,
    },
  },
  {
    kind: "tool_call",
    id: "t2",
    toolName: "edit",
    summary: "src/dates.ts",
    status: "succeeded",
    result: {
      content: "Edited src/dates.ts",
      isError: false,
      details: {
        kind: "edit_diff",
        rows: [
          { kind: "context", lineNumber: 1, text: "export function parse(s: string) {" },
          { kind: "removal", lineNumber: 2, text: "  return new Date(s);" },
          { kind: "addition", lineNumber: 2, text: "  return new Date(`${s}T00:00:00Z`);" },
          { kind: "gap" },
          { kind: "context", lineNumber: 9, text: "}" },
        ],
      },
    },
  },
  {
    kind: "tool_call",
    id: "t3",
    toolName: "bash",
    summary: "bun test src/dates.test.ts",
    status: "failed",
    result: {
      content:
        "error: expect(received).toBe(expected)\nExpected: 2026-12-21\nReceived: 2026-12-20\n" +
        "a very long line ".repeat(20),
      isError: true,
      errorCode: "TOOL_EXIT_NONZERO",
    },
  },
  {
    kind: "tool_call",
    id: "t4",
    toolName: "lint_report",
    summary: '{"path":"src"}',
    status: "succeeded",
    result: {
      content: "2 warnings",
      isError: false,
      details: {
        kind: "extension_lines",
        lines: [
          [{ text: "warning ", tone: "warning" }, { text: "src/dates.ts:3 unused import" }],
          [{ text: "ok ", tone: "added" }, { text: "src/index.ts" }],
        ],
      },
    },
  },
  {
    kind: "compaction",
    id: "c1",
    reason: "threshold",
    status: "completed",
    contextTokensBefore: 182_400,
    contextTokensAfter: 21_300,
    costUsd: 0.0123,
    notes:
      "## Goal\nFix the date parsing test.\n## Progress\n- Read src/dates.ts\n- Edited parse()\n## Next steps\n- Run the tests again",
    readFiles: ["src/dates.ts", "src/dates.test.ts"],
    modifiedFiles: ["src/dates.ts"],
  },
  {
    kind: "compaction",
    id: "c2",
    reason: "threshold",
    status: "failed",
    failure: { message: "The summary request failed: MODEL_FAILURE" },
  },
  { kind: "verification", id: "v1", status: "succeeded", evidence: ["bun test: 12 passed"] },
  {
    kind: "outcome",
    id: "o1",
    status: "succeeded",
    workspaceChanged: true,
    partialChangesPossible: false,
  },
  { kind: "user", id: "u2", text: "/compact keep only the test notes" },
  {
    kind: "compaction",
    id: "c3",
    reason: "manual",
    status: "completed",
    contextTokensBefore: 40_100,
    contextTokensAfter: 6_200,
    notes: "## Goal\nKeep the test notes.",
    readFiles: [],
    modifiedFiles: [],
  },
  { kind: "notice", id: "n1", text: "Run cancelled by the person." },
  { kind: "extension_message", id: "e1", extensionId: "todo", text: "3 items left" },
  {
    kind: "outcome",
    id: "o2",
    status: "failed",
    failure: { code: "MODEL_FAILURE", message: "The provider refused the request (HTTP 400)." },
    workspaceChanged: false,
    partialChangesPossible: true,
  },
];

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const span = ({ text, tone }: { text: string; tone?: Tone }): string =>
  tone === undefined ? escapeHtml(text) : `<span class="t-${tone}">${escapeHtml(text)}</span>`;

const CSS = `
:root { color-scheme: light dark; --bg: #fafafa; --fg: #1f2328; --card: #fff; --line: #d0d7de;
  --meta: #6e7781; --added: #1a7f37; --removed: #cf222e; --warning: #9a6700; --accent: #0969da;
  --error: #d1242f; }
@media (prefers-color-scheme: dark) { :root { --bg: #0d1117; --fg: #e6edf3; --card: #161b22;
  --line: #30363d; --meta: #8b949e; --added: #3fb950; --removed: #f85149; --warning: #d29922;
  --accent: #58a6ff; --error: #ff7b72; } }
body { margin: 0; background: var(--bg); color: var(--fg);
  font: 14px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
header, main { max-width: 110ch; margin: 0 auto; padding: 16px; }
header h1 { font-size: 16px; margin: 0 0 8px; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 16px; margin: 0; color: var(--meta); }
dd { margin: 0; color: var(--fg); }
pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
.entry { background: var(--card); border: 1px solid var(--line); border-radius: 6px; padding: 8px 12px; margin: 0 0 8px; }
.entry.user { border-left: 3px solid var(--accent); }
details > summary { cursor: pointer; color: var(--meta); list-style: none; }
details > summary::before { content: "▸ "; } details[open] > summary::before { content: "▾ "; }
.t-meta { color: var(--meta); } .t-added { color: var(--added); } .t-removed { color: var(--removed); }
.t-warning { color: var(--warning); } .t-accent { color: var(--accent); } .t-error { color: var(--error); }
footer { color: var(--meta); text-align: center; padding: 16px; }
`;

function page(body: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml("Fix the failing date test")} · Coding Agent Session</title>
<style>${CSS}</style></head><body>
<header><h1>${escapeHtml("Fix the failing date test")}</h1><dl>
<dt>Session</dt><dd>0193f2c4-7a1e-7c3b-9d2e-5f6a7b8c9d0e</dd>
<dt>Repository</dt><dd>coding-agent</dd>
<dt>Model</dt><dd>opencode/deepseek-v4.1-flash</dd>
<dt>Created</dt><dd>2026-12-21 08:02 UTC</dd>
<dt>Exported</dt><dd>2026-12-21 09:15 UTC</dd>
<dt>Usage</dt><dd>${formatTokens(412_000)} in · ${formatTokens(18_300)} out · ${formatCost(0.0871)}</dd>
</dl></header>
<main>${body}</main>
<footer>Exported by Coding Agent 0.5.0 (f2d17ff)</footer></body></html>
`;
}

// Variant A: the whole view as the terminal would draw it at 100 columns.
const rowsA = sessionViewRows(view, 100, "expanded");
const variantA = page(`<pre>${rowsA.map((row) => row.spans.map(span).join("")).join("\n")}</pre>`);

// Variant B: one block per entry, unwrapped, notes in <details>.
const WIDE = 10_000;
const blocks = view.map((entry) => {
  const lines = (notes: "collapsed" | "expanded") =>
    sessionViewRows([entry], WIDE, notes).map((row) => row.spans.map(span).join(""));
  const kind = entry.kind;
  if (entry.kind === "compaction" && entry.status === "completed" && entry.notes) {
    const collapsed = lines("collapsed");
    const expanded = lines("expanded");
    const head = collapsed.slice(0, -1);
    const summary =
      collapsed
        .at(-1)
        ?.replace(/ · Ctrl\+O shows them/, "")
        .replace("▸ ", "") ?? "";
    const body = expanded.slice(head.length);
    return `<section class="entry ${kind}"><pre>${head.join("\n")}</pre><details><summary>${summary.trim()}</summary><pre>${body.join("\n")}</pre></details></section>`;
  }
  return `<section class="entry ${kind}"><pre>${lines("collapsed").join("\n")}</pre></section>`;
});
const variantB = page(blocks.join("\n"));

const out = process.argv[2] ?? "prototype-out";
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "variant-a.html"), variantA);
writeFileSync(join(out, "variant-b.html"), variantB);
console.log(`wrote ${join(out, "variant-a.html")} and ${join(out, "variant-b.html")}`);
