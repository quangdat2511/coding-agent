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
