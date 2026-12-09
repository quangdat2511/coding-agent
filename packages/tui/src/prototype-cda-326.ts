// PROTOTYPE (CDA-326): throwaway. How the Full-screen TUI shows slash-command autocomplete, argument
// completion, and the feedback of a slash command. Never merges into main.
//
// Two independent axes, switched in the driver:
// - Variant (where autocomplete shows): A list above the Prompt, B list below the Prompt (Pi), C no
//   list: ghost text in the Prompt and the candidate in the bottom border.
// - Feedback (where a command's result or refusal shows): 1 notice in the bottom border, 2 rows in
//   the Session view, 3 a toast above the Prompt.
import stringWidth from "string-width";
import { truncate } from "./text.ts";

export const VARIANTS = ["A", "B", "C"] as const;
export type Variant = (typeof VARIANTS)[number];
export const VARIANT_NAMES: Record<Variant, string> = {
  A: "list above Prompt",
  B: "list below Prompt (Pi)",
  C: "ghost text + border",
};

export const FEEDBACKS = ["1", "2", "3"] as const;
export type Feedback = (typeof FEEDBACKS)[number];
export const FEEDBACK_NAMES: Record<Feedback, string> = {
  "1": "border notice",
  "2": "Session view rows",
  "3": "toast above Prompt",
};

// The SlashCommandRegistry projection of CDA-323, plus the argument completions an Extension
// Command's getArgumentCompletions would give and whether a template is shadowed (CDA-325).
export interface CommandEntry {
  readonly name: string;
  // "built-in", "ext:<extension>", or the Prompt Template source: "cli", "user", "repo".
  readonly source: string;
  readonly description: string;
  readonly argumentHint?: string;
  readonly args?: readonly string[];
  readonly shadowedBy?: string;
}

export const CATALOG: readonly CommandEntry[] = [
  { name: "new", source: "built-in", description: "Start a new Session" },
  { name: "resume", source: "built-in", description: "Pick a saved Session to resume" },
  {
    name: "compact",
    source: "built-in",
    description: "Summarize the conversation to free context",
    argumentHint: "[focus]",
  },
  { name: "reload", source: "built-in", description: "Reload extensions and prompt templates" },
  { name: "help", source: "built-in", description: "List the slash commands" },
  { name: "quit", source: "built-in", description: "Quit Coding Agent" },
  {
    name: "review",
    source: "ext:reviewer",
    description: "Review the working-tree diff",
    argumentHint: "[path]",
    args: ["packages/tui/src/frame.tsx", "packages/tui/src/render.tsx", "packages/ai/src/"],
  },
  {
    name: "deploy",
    source: "ext:deployer",
    description: "Deploy the current branch",
    argumentHint: "<env>",
    args: ["preview", "staging", "production"],
  },
  { name: "todos", source: "ext:todos", description: "Show the todos the agent tracks" },
  {
    name: "fix-test",
    source: "repo",
    description: "Fix a failing test and explain the cause",
    argumentHint: "<test-file>",
  },
  {
    name: "commit-msg",
    source: "repo",
    description: "Write a commit message for the staged diff",
  },
  {
    name: "explain",
    source: "user",
    description: "Explain code for a newcomer, with an analogy",
    argumentHint: "[symbol]",
  },
  { name: "changelog", source: "cli", description: "Draft release notes since the last tag" },
  // A repo-local template named like an Extension Command: hidden from autocomplete (CDA-325).
  {
    name: "review",
    source: "repo",
    description: "Review checklist (shadowed)",
    shadowedBy: "ext:reviewer",
  },
];

export const VISIBLE = CATALOG.filter((entry) => entry.shadowedBy === undefined);

// ---- state ---------------------------------------------------------------------------------

let variant: Variant = "A";
let feedback: Feedback = "1";
let selected = 0;
let lastQuery = "";
let dismissedFor: string | undefined;
// Feedback 3: a toast above the Prompt, cleared by the next key. `lines` > 1 for /help.
let toast: { readonly lines: readonly ToastLine[] } | undefined;
// Feedback 1: a notice for the bottom border, picked up by the next draw.
let pendingNotice: string | undefined;
// Whether Enter on a name completion also submits (Pi) or only completes when args are expected.
// VERDICT (CDA-326): Enter only completes a command whose argument is required ("<...>").
let enterSubmits: "always" | "unless-args" = "unless-args";

export interface ToastLine {
  readonly text: string;
  readonly tone?: "warning" | "meta" | "accent";
}

export const prototypeVariant = () => variant;
export const setPrototypeVariant = (next: Variant) => {
  variant = next;
};
export const prototypeFeedback = () => feedback;
export const setPrototypeFeedback = (next: Feedback) => {
  feedback = next;
};
export const enterMode = () => enterSubmits;
export const toggleEnterMode = () => {
  enterSubmits = enterSubmits === "always" ? "unless-args" : "always";
};
export const setToast = (lines: readonly ToastLine[] | undefined) => {
  toast = lines === undefined ? undefined : { lines };
};
export const currentToast = () => toast;
export const setPendingNotice = (text: string) => {
  pendingNotice = text;
};
export const takePendingNotice = () => {
  const text = pendingNotice;
  pendingNotice = undefined;
  return text;
};
export const resetCompletion = () => {
  selected = 0;
  lastQuery = "";
  dismissedFor = undefined;
};

// ---- matching ------------------------------------------------------------------------------

// Pi's fuzzyFilter in spirit: a prefix beats a substring beats a subsequence; no match drops out.
function score(candidate: string, query: string): number | undefined {
  if (query === "") return 0;
  const c = candidate.toLowerCase();
  const q = query.toLowerCase();
  if (c.startsWith(q)) return 0;
  const at = c.indexOf(q);
  if (at >= 0) return 10 + at;
  let gaps = 0;
  let from = 0;
  for (const ch of q) {
    const found = c.indexOf(ch, from);
    if (found < 0) return undefined;
    gaps += found - from;
    from = found + 1;
  }
  return 100 + gaps;
}

function fuzzy<T>(items: readonly T[], key: (item: T) => string, query: string): T[] {
  return items
    .map((item, index) => ({ item, index, s: score(key(item), query) }))
    .filter((x): x is { item: T; index: number; s: number } => x.s !== undefined)
    .sort((a, b) => a.s - b.s || a.index - b.index)
    .map((x) => x.item);
}

// ---- completion ----------------------------------------------------------------------------

export type Completion =
  | {
      readonly phase: "name";
      readonly query: string;
      readonly items: readonly CommandEntry[];
      readonly selected: number;
    }
  | {
      readonly phase: "arg";
      readonly command: CommandEntry;
      readonly query: string;
      readonly items: readonly string[];
      readonly selected: number;
    }
  | { readonly phase: "hint"; readonly command: CommandEntry };

// What autocomplete shows for the Prompt's text, or nothing. Only a one-line Prompt that starts
// with "/" completes, and only while the cursor is at the end.
export function completionFor(text: string, cursor: number): Completion | undefined {
  if (!text.startsWith("/") || text.includes("\n") || cursor !== text.length) return undefined;
  if (dismissedFor === text) return undefined;
  if (dismissedFor !== undefined) dismissedFor = undefined;
  if (text !== lastQuery) {
    selected = 0;
    lastQuery = text;
  }
  const space = text.indexOf(" ");
  if (space < 0) {
    const query = text.slice(1);
    const items = fuzzy(VISIBLE, (e) => e.name, query);
    if (items.length === 0) return undefined;
    // An exact name the person finished typing still shows, so its hint is in view.
    selected = Math.min(selected, items.length - 1);
    return { phase: "name", query, items, selected };
  }
  const name = text.slice(1, space);
  const command = VISIBLE.find((e) => e.name === name);
  if (command === undefined) return undefined;
  const query = text.slice(space + 1);
  if (command.args !== undefined) {
    const items = fuzzy(command.args, (a) => a, query);
    if (items.length === 0 || (items.length === 1 && items[0] === query)) return undefined;
    selected = Math.min(selected, items.length - 1);
    return { phase: "arg", command, query, items, selected };
  }
  if (command.argumentHint !== undefined && query === "") return { phase: "hint", command };
  return undefined;
}

export function moveSelection(completion: Completion, direction: -1 | 1) {
  if (completion.phase === "hint") return;
  const n = completion.items.length;
  selected = (completion.selected + direction + n) % n;
}

export function dismiss(text: string) {
  dismissedFor = text;
}

// The text Tab puts in the Prompt, and whether Enter then submits it.
export function accept(completion: Completion): { text: string; submit: boolean } | undefined {
  switch (completion.phase) {
    case "name": {
      const entry = completion.items[completion.selected];
      if (entry === undefined) return undefined;
      const required = entry.argumentHint?.startsWith("<") === true;
      const submit = enterSubmits === "always" || !required;
      return { text: submit ? `/${entry.name}` : `/${entry.name} `, submit };
    }
    case "arg": {
      const arg = completion.items[completion.selected];
      if (arg === undefined) return undefined;
      return { text: `/${completion.command.name} ${arg}`, submit: true };
    }
    case "hint":
      return undefined;
  }
}

// What Tab inserts (never submits).
export function tabText(completion: Completion): string | undefined {
  switch (completion.phase) {
    case "name": {
      const entry = completion.items[completion.selected];
      if (entry === undefined) return undefined;
      return entry.argumentHint !== undefined ? `/${entry.name} ` : `/${entry.name}`;
    }
    case "arg": {
      const arg = completion.items[completion.selected];
      return arg === undefined ? undefined : `/${completion.command.name} ${arg}`;
    }
    case "hint":
      return undefined;
  }
}

// ---- drawing -------------------------------------------------------------------------------

export interface PopupSpan {
  readonly text: string;
  readonly dim?: boolean;
  readonly inverse?: boolean;
  readonly tone?: "warning" | "meta" | "accent";
}
export type PopupRow = readonly PopupSpan[];

const MAX_VISIBLE = 5;

// The rows the list asks for (variants A and B), before the frame shares the terminal out.
export function wantedRows(completion: Completion | undefined): number {
  if (completion === undefined || variant === "C") return 0;
  if (completion.phase === "hint") return 1;
  const n = completion.items.length;
  return Math.min(n, MAX_VISIBLE) + (n > MAX_VISIBLE ? 1 : 0);
}

const sourceLabel = (source: string) => (source === "built-in" ? "" : source);

// The list, windowed around the selected item to fit `height` rows, `columns` wide. Narrow
// terminals drop the description, then the source.
export function popupRows(
  completion: Completion | undefined,
  height: number,
  columns: number,
): PopupRow[] {
  if (completion === undefined || height <= 0) return [];
  if (completion.phase === "hint") {
    const c = completion.command;
    return [
      [
        { text: `/${c.name} `, dim: true },
        { text: c.argumentHint ?? "", tone: "accent" },
        { text: `  ${c.description}`, dim: true },
      ],
    ];
  }
  const n = completion.items.length;
  const counter = n > MAX_VISIBLE && height >= 2;
  const slots = Math.max(1, Math.min(MAX_VISIBLE, height - (counter ? 1 : 0)));
  const first = Math.max(0, Math.min(completion.selected - slots + 1, n - slots));
  const start = Math.max(0, Math.min(first, completion.selected));
  const rows: PopupRow[] = [];
  if (completion.phase === "arg") {
    for (let i = start; i < Math.min(n, start + slots); i++) {
      const arg = completion.items[i] ?? "";
      const on = i === completion.selected;
      rows.push([{ text: on ? "▸ " : "  " }, { text: truncate(arg, columns - 2), inverse: on }]);
    }
  } else {
    const items = completion.items;
    const nameWidth = Math.min(
      24,
      Math.max(...items.map((e) => stringWidth(`/${e.name} ${e.argumentHint ?? ""}`.trim()))),
    );
    const sourceWidth = Math.max(0, ...items.map((e) => stringWidth(sourceLabel(e.source))));
    const showSource = columns >= 2 + nameWidth + 2 + sourceWidth;
    const descRoom = columns - 2 - nameWidth - 2 - (showSource ? sourceWidth + 2 : 0);
    const showDesc = descRoom >= 12;
    for (let i = start; i < Math.min(n, start + slots); i++) {
      const e = items[i];
      if (e === undefined) continue;
      const on = i === completion.selected;
      const name = `/${e.name}`;
      const hint = e.argumentHint === undefined ? "" : ` ${e.argumentHint}`;
      const pad = " ".repeat(Math.max(0, nameWidth - stringWidth(name + hint)));
      const row: PopupSpan[] = [
        { text: on ? "▸ " : "  " },
        { text: truncate(name, nameWidth), inverse: on },
        { text: hint + pad, dim: true },
      ];
      if (showDesc) {
        row.push({ text: `  ${truncate(e.description, descRoom).padEnd(descRoom)}`, dim: !on });
      }
      if (showSource) {
        row.push({
          text: `  ${sourceLabel(e.source).padStart(sourceWidth)}`,
          tone: "meta",
        });
      }
      rows.push(row);
    }
  }
  if (counter) {
    rows.push([{ text: `  ${completion.selected + 1}/${n}  ↑↓ more`, dim: true }]);
  }
  return rows;
}

// Variant C: the dimmed rest of the selected candidate after the cursor.
export function ghostText(completion: Completion | undefined): string {
  if (variant !== "C" || completion === undefined) return "";
  if (completion.phase === "name") {
    const e = completion.items[completion.selected];
    if (e === undefined || !e.name.toLowerCase().startsWith(completion.query.toLowerCase())) {
      return "";
    }
    return e.name.slice(completion.query.length) + (e.argumentHint ? ` ${e.argumentHint}` : "");
  }
  if (completion.phase === "arg") {
    const a = completion.items[completion.selected] ?? "";
    return a.toLowerCase().startsWith(completion.query.toLowerCase())
      ? a.slice(completion.query.length)
      : "";
  }
  return completion.command.argumentHint ?? "";
}

// Variant C: the bottom border in place of the key hints while autocomplete is open.
export function borderLine(completion: Completion | undefined): string | undefined {
  if (variant !== "C" || completion === undefined) return undefined;
  if (completion.phase === "hint") {
    const c = completion.command;
    return `/${c.name} ${c.argumentHint ?? ""} · ${c.description}`;
  }
  const n = completion.items.length;
  if (completion.phase === "arg") {
    const a = completion.items[completion.selected] ?? "";
    return `${a} · ${completion.selected + 1}/${n} ↑↓ · Tab complete · Esc close`;
  }
  const e = completion.items[completion.selected];
  if (e === undefined) return undefined;
  const source = sourceLabel(e.source);
  return `/${e.name} · ${e.description}${source === "" ? "" : ` · ${source}`} · ${completion.selected + 1}/${n} ↑↓ · Tab`;
}

// Variants A and B: the key hints while the list is open.
export const LIST_HINTS = "↑↓ choose · Tab complete · Enter run · Esc close";
