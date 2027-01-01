import { stripVTControlCharacters } from "node:util";
import type { Tone } from "./colors.ts";
import {
  assistantStatusLines,
  assistantTextLines,
  compactionNotesLines,
  compactionNotesSummary,
  compactionStatusLines,
  type DisplayView,
  hasCompactionNotes,
  hasReasoning,
  type RowSpan,
  reasoningLines,
  sessionViewRows,
  TASK_MARKER,
} from "./rows.ts";
import type { SessionViewEntry } from "./types.ts";

export interface SessionHtmlPage {
  readonly title: string;
  readonly facts: readonly { readonly label: string; readonly value: string }[];
  readonly sessionView: readonly SessionViewEntry[];
  readonly footer: string;
  readonly note?: string;
}

const UNWRAPPED = Number.MAX_SAFE_INTEGER;
const PAGE_VIEW: DisplayView = { details: "expanded", thinking: "shown" };
const COLLAPSED_THINKING_VIEW: DisplayView = { ...PAGE_VIEW, thinking: "collapsed" };

const POLICY = "default-src 'none'; style-src 'unsafe-inline'";

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

interface PageColor {
  readonly light: string;
  readonly dark: string;
}

const PAGE_TONE_COLORS: Readonly<Record<Tone, PageColor>> = {
  added: { light: "#1a7f37", dark: "#3fb950" },
  removed: { light: "#cf222e", dark: "#f85149" },
  meta: { light: "#59636e", dark: "#9198a1" },
  accent: { light: "#0969da", dark: "#58a6ff" },
  warning: { light: "#9a6700", dark: "#d29922" },
  error: { light: "#a40e26", dark: "#ff9492" },
};

const toneRules = (rule: (tone: string, color: PageColor) => string) =>
  Object.entries(PAGE_TONE_COLORS)
    .map(([tone, color]) => rule(tone, color))
    .join("\n");

// A lead in the flow would let the browser break between it and a long word, leaving a blank line.
const STYLE = `
:root {
color-scheme: light dark;
--page: #f6f8fa; --card: #ffffff; --line: #d1d9e0; --text: #1f2328;
${toneRules((tone, { light }) => `--${tone}: ${light};`)}
}
@media (prefers-color-scheme: dark) {
:root {
--page: #0d1117; --card: #161b22; --line: #30363d; --text: #e6edf3;
${toneRules((tone, { dark }) => `--${tone}: ${dark};`)}
}
}
* { box-sizing: border-box; }
body { max-width: 110ch; margin: 0 auto; padding: 16px; background: var(--page); color: var(--text);
font: 14px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
h1 { margin: 0 0 8px; font-size: 16px; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 2ch; margin: 0; }
dt, .note, footer { color: var(--meta); }
dd { margin: 0; }
.note { margin: 8px 0 0; }
main { margin: 16px 0; }
.entry { margin: 0 0 8px; padding: 8px 12px; background: var(--card); border: 1px solid var(--line);
border-radius: 6px; }
.entry.user { border-left: 3px solid var(--accent); }
.row { position: relative; padding-left: min(var(--lead, 0ch), 50vw); white-space: pre-wrap; }
.lead { position: absolute; left: 0; max-width: 50vw; overflow: hidden; white-space: pre; }
summary { padding-left: 2ch; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary::before { content: "▸ "; }
details[open] > summary::before { content: "▾ "; }
#thinking { position: absolute; opacity: 0; pointer-events: none; }
.toggle { display: inline-block; margin: 8px 0 0; padding: 2px 1ch; background: var(--card);
border: 1px solid var(--line); border-radius: 6px; cursor: pointer; user-select: none; }
.toggle:hover { border-color: var(--accent); }
#thinking:focus-visible ~ header .toggle { outline: 2px solid var(--accent); outline-offset: 2px; }
#thinking:checked ~ header .collapse { display: none; }
#thinking:not(:checked) ~ header .expand { display: none; }
#thinking:checked ~ main .reasoning { display: none; }
#thinking:not(:checked) ~ main .reasoning-collapsed { display: none; }
${toneRules((tone) => `.tone-${tone} { color: var(--${tone}); }`)}
`;

// Firefox keeps a checkbox checked across a reload, which autocomplete="off" stops.
const THINKING_CHECKBOX =
  '<input type="checkbox" id="thinking" autocomplete="off" aria-label="Collapse thinking">\n';
const THINKING_BUTTON =
  '<div><label class="toggle" for="thinking"><span class="collapse">Collapse thinking</span>' +
  '<span class="expand">Expand thinking</span></label></div>';

export function renderSessionViewHtml(page: SessionHtmlPage): string {
  const title = htmlText(page.title);
  const facts = page.facts
    .map(({ label, value }) => `<dt>${htmlText(label)}</dt><dd>${htmlText(value)}</dd>`)
    .join("");
  const note = page.note === undefined ? "" : `<p class="note">${htmlText(page.note)}</p>`;
  const [checkbox, button] = page.sessionView.some(hasReasoning)
    ? [THINKING_CHECKBOX, THINKING_BUTTON]
    : ["", ""];
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${POLICY}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
${checkbox}<header><h1>${title}</h1><dl>${facts}</dl>${note}${button}</header>
<main>${page.sessionView.map(entryHtml).join("\n")}</main>
<footer>${htmlText(page.footer)}</footer>
</body>
</html>
`;
}

function entryHtml(entry: SessionViewEntry): string {
  return `<section class="entry ${entry.kind}">${entryBody(entry)}</section>`;
}

function entryBody(entry: SessionViewEntry): string {
  switch (entry.kind) {
    case "compaction":
      return compactionBody(entry);
    case "assistant":
      return assistantBody(entry);
    case "user":
    case "tool_call":
    case "verification":
    case "notice":
    case "extension_message":
    case "outcome":
      return rowsHtml(sessionViewRows([entry], UNWRAPPED, PAGE_VIEW).map((row) => row.spans));
    default: {
      const unhandled: never = entry;
      throw new Error(`Unhandled Session view entry: ${JSON.stringify(unhandled)}`);
    }
  }
}

function assistantBody(entry: Extract<SessionViewEntry, { kind: "assistant" }>): string {
  const status = rowsHtml(assistantStatusLines(entry, UNWRAPPED));
  const text = rowsHtml(assistantTextLines(entry, UNWRAPPED));
  if (!hasReasoning(entry)) {
    return status + text;
  }
  const expanded = rowsHtml(reasoningLines(entry, UNWRAPPED, PAGE_VIEW));
  const collapsed = rowsHtml(reasoningLines(entry, UNWRAPPED, COLLAPSED_THINKING_VIEW));
  return `${status}<div class="reasoning">${expanded}</div><div class="reasoning-collapsed">${collapsed}</div>${text}`;
}

function compactionBody(entry: Extract<SessionViewEntry, { kind: "compaction" }>): string {
  const status = rowsHtml(compactionStatusLines(entry, UNWRAPPED));
  if (!hasCompactionNotes(entry)) {
    return status;
  }
  const summary = `<summary class="tone-meta">${htmlText(compactionNotesSummary(entry))}</summary>`;
  return `${status}<details>${summary}${rowsHtml(compactionNotesLines(entry, UNWRAPPED))}</details>`;
}

function rowsHtml(lines: readonly (readonly RowSpan[])[]): string {
  return lines.map(rowHtml).join("");
}

function rowHtml(spans: readonly RowSpan[]): string {
  const shown = spans.map((span) => ({ ...span, text: printable(span.text) }));
  const lead = leadOf(shown.map(({ text }) => text).join(""));
  const body = withoutLead(shown, lead.length).map(spanHtml).join("") || "<br>";
  return lead === ""
    ? `<div class="row">${body}</div>`
    : `<div class="row" style="--lead: ${lead.length}ch"><span class="lead">${lead}</span>${body}</div>`;
}

function leadOf(text: string): string {
  const marker = text.startsWith(TASK_MARKER) ? TASK_MARKER : "";
  return marker + (text.slice(marker.length).match(/^ */)?.[0] ?? "");
}

function withoutLead(spans: readonly RowSpan[], length: number): RowSpan[] {
  let left = length;
  return spans.flatMap((span) => {
    const text = span.text.slice(left);
    left = Math.max(0, left - span.text.length);
    return text === "" ? [] : [{ ...span, text }];
  });
}

function spanHtml({ text, tone }: RowSpan): string {
  return tone === undefined
    ? htmlText(text)
    : `<span class="tone-${tone}">${htmlText(text)}</span>`;
}

// Rows keep escape sequences for Ink to draw or drop, and a browser would show them as characters.
function printable(text: string): string {
  return stripVTControlCharacters(text).replace(
    /(?![\n\t])[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu,
    "",
  );
}

function htmlText(text: string): string {
  return printable(text).replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);
}
