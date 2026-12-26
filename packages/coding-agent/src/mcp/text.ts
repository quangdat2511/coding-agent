import type { Redact } from "../diagnostics.ts";

// Text helpers for what an MCP Server sends. All of it is untrusted, and each helper that shortens
// text redacts it first: a secret cut in half no longer matches.

export const SNIPPET_LENGTH = 160;

// One line without control characters, which could move the terminal's cursor.
export const oneLine = (text: string): string =>
  text
    .replace(/\s+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();

// At most `limit` code points, the ellipsis included.
export function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  // A code point takes at most two code units, so this prefix is always enough to decide.
  const points = Array.from(text.slice(0, 2 * limit + 2));
  return points.length <= limit ? text : `${points.slice(0, limit - 1).join("")}…`;
}

// Redacted again afterwards, because dropping a control character can join a secret that it split.
export const redactedLine = (text: string, redact: Redact): string => redact(oneLine(redact(text)));

// For what a person approves: nothing is dropped or joined, and a character that could break the line
// or move the cursor shows as its escape. JSON.stringify leaves some of those as they are.
export const redactedExactLine = (text: string, redact: Redact): string =>
  redact(text).replace(
    /[\p{Cc}\u2028\u2029]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

export const counted = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

// The first line that is not blank, as system prompt snippets and resource listings show it.
export function redactedSnippet(text: string, redact: Redact): string {
  const first = redact(text)
    .split(/\r?\n/)
    .find((line) => line.trim() !== "");
  return shorten(redactedLine(first ?? "", redact), SNIPPET_LENGTH);
}
