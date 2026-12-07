import stringWidth from "string-width";

// Text cut to `columns` columns, with an ellipsis in place of what is cut. A non-positive budget
// leaves no room even for the ellipsis, which callers such as sessionUsageLine may ask for.
export function truncate(text: string, columns: number): string {
  if (columns <= 0) {
    return "";
  }
  if (stringWidth(text) <= columns) {
    return text;
  }
  let kept = "";
  let width = 0;
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    const next = stringWidth(segment);
    if (width + next > columns - 1) {
      break;
    }
    kept += segment;
    width += next;
  }
  return `${kept}…`;
}

// Text cut to `columns` columns and padded with spaces to exactly that many, by terminal width,
// so the next column lines up whatever the characters before it.
export function fit(text: string, columns: number): string {
  const cut = truncate(text, columns);
  return cut + " ".repeat(Math.max(0, columns - stringWidth(cut)));
}

// An Extension's text on one terminal row: a line break becomes a space, a tab four, and any other
// control character, an escape sequence included, is dropped, because an Extension's text may not
// move the cursor or draw colors of its own.
export function oneRow(text: string): string {
  return text
    .replace(/\r\n?|\n/g, " ")
    .replace(/\t/g, "    ")
    .replace(/\p{Cc}/gu, "");
}

// Collapses each run of whitespace into one space and drops other control characters, without
// trimming outer spaces so adjacent styled spans keep spaces between them.
export function collapseInline(text: string): string {
  return text.replace(/\s+/g, " ").replace(/\p{Cc}/gu, "");
}

// A border is one row, so the text in it is too: a line break or a tab, as in an error message
// that a refusal quotes, would split the border across two rows and push the frame past the
// screen. Each run of white space becomes one space, and other control characters, which would
// move the cursor as they do in the Session view (rows.ts), are dropped.
export function oneLine(text: string): string {
  return collapseInline(text).trim();
}
